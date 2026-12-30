import {
  CRITICAL_OPEN_MAX,
  type CriticalBlocker,
  type CriticalEmailState,
  type EmailNotifyState,
  type Notice,
  type Notifier,
  type NotifyFlushQueue,
  type NotifyLedger,
  type WaitingMerge,
} from "@andy/contracts";
import { HALTING_CAUSES, haltingCauseOf, isHaltingMerge } from "./critical-blockers";
import { inboxCards, type NeedsYou } from "./inbox-order";
import { plainLine } from "./notify-email";
import type { PushNotice } from "./notify-push";
import type { NeedsYouPushOutcome } from "./push-notices";

/**
 * The at-once email for blockers that stop all work (AI-901, ADR-0299). A sweep reads every
 * halting row (blockers, fix PRs waiting for Andy's merge, halting tickets) and emails the ones
 * not emailed yet, in one email, past the 10-minute batching window the other Needs-you email
 * waits for. Each is emailed once while it lasts; settled and back, it is emailed again. Its own
 * cap (ADR-0191): `CRITICAL_EMAIL_DAILY_CAP` a UTC day. The sweep runs on the email flush
 * queue's path every `CRITICAL_SWEEP_MS`, so a blocker that starts while Andy is away reaches
 * him within that. AI-1368: a new held repo, quota pause or stalled project also pushes at once,
 * one push per row, in the same sweep (halting tickets and fix PRs push from the ticket hook).
 */

/** At-once blocker emails a UTC day (ADR-0191); past it, the inbox, banner and digest still show them. */
export const CRITICAL_EMAIL_DAILY_CAP = 6;
/** How often the sweep runs: the longest a new blocker waits for its email. */
export const CRITICAL_SWEEP_MS = 15 * 60_000;

/** One halting row, as the email names it. `title` may hold agent text: made plain when sent. */
export interface CriticalNotice {
  /** Stable while the row lasts: the blocker's id, the PR's URL, the ticket's id. */
  id: string;
  /** The project's key, or "All" for a blocker of every project. */
  project: string;
  title: string;
  why: string;
  /** Where Andy settles it, on the app's origin. */
  link: string;
  /**
   * AI-1368: the push for a blocker row that is not a ticket: fixed phrases and a project key
   * only. Absent: the row does not push from the sweep.
   */
  push?: PushNotice;
}

/** The push for a blocker row, or none (GitHub's limit clears itself: never pushed). */
function blockerPush(b: CriticalBlocker, projectKey: string, path: string): PushNotice | null {
  if (b.cause === "quota_paused") {
    return { kind: "quota_paused", projectKey: null, ticketKey: null, path };
  }
  if (b.cause === "main_red" || b.cause === "project_stalled") {
    return { kind: "blocks_all_work", projectKey, ticketKey: null, path };
  }
  return null;
}

/**
 * Every halting row in Needs-you, in inbox order: blockers, then fix PRs waiting for his merge,
 * then halting tickets. Projects whose email switch is off are left out (as the other email).
 */
export function criticalNotices(input: {
  inbox: NeedsYou;
  merges: readonly WaitingMerge[];
  blockers: readonly CriticalBlocker[];
  projects: readonly { id: string; key: string; emailNotifications?: boolean }[];
  appUrl: string;
}): CriticalNotice[] {
  const byId = new Map(input.projects.map((p) => [p.id, p]));
  const emails = (projectId: string | null) =>
    projectId === null || byId.get(projectId)?.emailNotifications !== false;
  const key = (projectId: string | null) =>
    projectId === null ? "All" : (byId.get(projectId)?.key ?? projectId.toUpperCase());
  const at = (projectId: string, path: string) =>
    `${input.appUrl}/p/${encodeURIComponent(projectId)}${path}`;
  const out: CriticalNotice[] = [];
  for (const b of input.blockers) {
    if (!emails(b.projectId)) continue;
    // AI-917: GitHub's limit clears itself within the hour and needs nothing from Andy: shown
    // in Needs-you while it lasts, never emailed (each server knows it on its own, so a row
    // that comes and goes between servers would email again and again).
    if (b.cause === "github_limited") continue;
    const path = `/all/inbox?item=${encodeURIComponent(b.id)}`;
    const push = blockerPush(b, key(b.projectId), path);
    out.push({
      id: b.id,
      project: key(b.projectId),
      title: b.title,
      why: b.detail ? `${b.why} ${b.detail}` : b.why,
      link: `${input.appUrl}${path}`,
      ...(push ? { push } : {}),
    });
  }
  for (const m of input.merges) {
    if (!isHaltingMerge(m) || !emails(m.projectId)) continue;
    out.push({
      id: m.prUrl,
      project: key(m.projectId),
      title: `${m.ticketKey}: ${m.ticketTitle}`,
      why: `${HALTING_CAUSES.fix_merge.why} PR #${m.prNumber}.`,
      link: at(m.projectId, `/t/${encodeURIComponent(m.ticketKey)}`),
    });
  }
  for (const card of inboxCards(input.inbox, undefined, { fold: false }).active) {
    const t = card.ticket;
    const cause = t ? haltingCauseOf(t) : null;
    if (!t || !cause || !emails(card.projectId)) continue;
    out.push({
      id: t.id,
      project: key(card.projectId),
      title: `${t.key}: ${t.title}`,
      why: HALTING_CAUSES[cause].why,
      link: at(card.projectId, `/t/${encodeURIComponent(t.key)}`),
    });
  }
  return out;
}

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

export type CriticalTake =
  | { kind: "none" }
  | { kind: "send"; notices: CriticalNotice[] }
  /** The email's cap is reached; `notices` are the new rows, still pushed (AI-1368). */
  | { kind: "capped"; count: number; notices: CriticalNotice[] };

/**
 * Which notices to email now: those not already emailed. Every open id is remembered (settled
 * ones forgotten, unless the read was `partial`), the cap counted. Pure: runs inside the
 * ledger's transaction.
 */
export function takeNewCritical(
  state: EmailNotifyState | null,
  all: readonly CriticalNotice[],
  now: Date,
  partial = false,
): { state: EmailNotifyState; result: CriticalTake } {
  // Past CRITICAL_OPEN_MAX the rest wait in the inbox and banner: remembering only some of
  // them would email the forgotten ones again every sweep.
  const notices = all.slice(0, CRITICAL_OPEN_MAX);
  const base: EmailNotifyState = state ?? {
    day: utcDay(now),
    sent: 0,
    overflowSent: false,
    pending: [],
    pendingExtra: 0,
    windowEndsAt: null,
  };
  const prior = base.critical;
  const day = utcDay(now);
  const sent = prior && prior.day === day ? prior.sent : 0;
  const before = new Set(prior?.open ?? []);
  const fresh = notices.filter((n) => !before.has(n.id));
  // A partial read keeps every id sent before: one missing now may only be unread.
  const ids = notices.map((n) => n.id);
  const kept = partial ? [...(prior?.open ?? []).filter((id) => !ids.includes(id)), ...ids] : ids;
  const open = kept.slice(-CRITICAL_OPEN_MAX);
  const keep = (next: CriticalEmailState) => ({ ...base, critical: next });
  if (fresh.length === 0) {
    const same = prior !== undefined && prior.open.join("\n") === open.join("\n");
    return { state: same ? base : keep({ open, day, sent }), result: { kind: "none" } };
  }
  if (sent >= CRITICAL_EMAIL_DAILY_CAP) {
    // Remembered as emailed: past the cap the inbox, banner and digest carry them.
    return {
      state: keep({ open, day, sent }),
      result: { kind: "capped", count: fresh.length, notices: fresh },
    };
  }
  return { state: keep({ open, day, sent: sent + 1 }), result: { kind: "send", notices: fresh } };
}

/**
 * The email for new halting rows. The subject holds no agent text: a count and fixed words. The
 * body names each, why it stops all work, and its link.
 */
export function composeCriticalEmail(notices: readonly CriticalNotice[], appUrl: string): Notice {
  const n = notices.length;
  const lines = notices.flatMap((x) => [
    `${x.project}: ${plainLine(x.title)}`,
    `  Why it blocks all work: ${plainLine(x.why, 400)}`,
    `  ${x.link}`,
    "",
  ]);
  lines.push(`Inbox: ${appUrl}/all/inbox`);
  const only = n === 1 ? notices[0] : null;
  return {
    title: `andy-intelligence: ${n === 1 ? "1 item is" : `${n} items are`} blocking all work`,
    body: lines.join("\n"),
    urgency: "high",
    link: only ? only.link : `${appUrl}/all/inbox`,
  };
}

export type CriticalSweepOutcome = "none" | "sent" | "capped" | "failed";

export interface CriticalNoticesDeps {
  ledger: NotifyLedger;
  notifier: Notifier;
  /** The email flush queue: the next sweep is queued on it; null: no repeat (local dev). */
  queue: NotifyFlushQueue | null;
  appUrl: string;
  /** AI-1368: sends a row's push to every owner's devices; null or absent: push is not configured. */
  push?: { notify: (notice: PushNotice) => Promise<NeedsYouPushOutcome> } | null;
  /**
   * Every halting row now; `partial` when a source failed, so rows emailed before and missing
   * now stay counted as sent (a read flake never re-sends one).
   */
  read: () => Promise<{ notices: CriticalNotice[]; partial: boolean }>;
  now?: () => Date;
}

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) =>
  console.log(JSON.stringify({ severity, message, component: "critical-notices", ...fields }));

export class CriticalNotices {
  private readonly now: () => Date;

  constructor(private readonly deps: CriticalNoticesDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Pushes and emails the halting rows not sent yet, then queues the next sweep. Never throws: a
   * sweep runs beside the Needs-you flush and must not break it. A failed email forgets the ids
   * no device took a push for, so the next sweep tries them again; a pushed row never pushes twice.
   */
  async sweep(): Promise<CriticalSweepOutcome> {
    try {
      return await this.run();
    } catch (err) {
      log("ERROR", "blocker sweep failed", { error: String(err) });
      return "failed";
    } finally {
      await this.ensureScheduled();
    }
  }

  private async run(): Promise<CriticalSweepOutcome> {
    const { notices, partial } = await this.deps.read();
    const now = this.now();
    const take = await this.deps.ledger.update((s) => takeNewCritical(s, notices, now, partial));
    if (take.kind === "none") return "none";
    // The push goes past the email's cap; the push's own caps and settings still apply.
    const pushed = await this.pushEach(take.notices);
    if (take.kind === "capped") {
      log("WARNING", "blocker email cap reached: not emailed", { count: take.count });
      return "capped";
    }
    try {
      await this.deps.notifier.notify(composeCriticalEmail(take.notices, this.deps.appUrl));
    } catch (err) {
      const ids = new Set(take.notices.map((n) => n.id).filter((id) => !pushed.has(id)));
      await this.deps.ledger.update((s) => ({ state: forget(s, ids, now), result: null }));
      log("ERROR", "blocker email failed", { count: ids.size, error: String(err) });
      return "failed";
    }
    log("INFO", "blocker email sent", { count: take.notices.length });
    return "sent";
  }

  /**
   * One push per new row that has one. Returns the ids a device took, or a cap held (the device
   * already got the "More items need you" push). A failed push is logged; the email still goes.
   */
  private async pushEach(notices: readonly CriticalNotice[]): Promise<Set<string>> {
    const pushed = new Set<string>();
    const push = this.deps.push;
    if (!push) return pushed;
    for (const n of notices) {
      if (!n.push) continue;
      try {
        const outcome = await push.notify(n.push);
        if (outcome === "pushed" || outcome === "held") pushed.add(n.id);
      } catch (err) {
        log("ERROR", "blocker push failed", { kind: n.push.kind, error: String(err) });
      }
    }
    return pushed;
  }

  /** Queues the next sweep at the next `CRITICAL_SWEEP_MS` boundary (deduped per time). */
  async ensureScheduled(): Promise<void> {
    if (!this.deps.queue) return;
    const at = nextSweepAt(this.now());
    try {
      await this.deps.queue.schedule(at);
    } catch (err) {
      log("ERROR", "next blocker sweep not queued", { at, error: String(err) });
    }
  }
}

/**
 * The next sweep boundary at least `SWEEP_SLACK_MS` after `now`: aligned, so every instance
 * queues the same instant. The slack keeps a tick delivered a little early from naming its own
 * boundary, whose task name is already taken, which would end the chain.
 */
export function nextSweepAt(now: Date): string {
  const t = now.getTime() + SWEEP_SLACK_MS;
  return new Date((Math.floor(t / CRITICAL_SWEEP_MS) + 1) * CRITICAL_SWEEP_MS).toISOString();
}

const SWEEP_SLACK_MS = 60_000;

/** Takes failed ids out of `open` and gives the day's slot back, so the next sweep retries. */
function forget(state: EmailNotifyState | null, ids: ReadonlySet<string>, now: Date) {
  const base = state ?? takeNewCritical(null, [], now).state;
  const c = base.critical;
  if (!c) return base;
  const sent = c.day === utcDay(now) ? Math.max(0, c.sent - 1) : c.sent;
  return { ...base, critical: { ...c, open: c.open.filter((id) => !ids.has(id)), sent } };
}
