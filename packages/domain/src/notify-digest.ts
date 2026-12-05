import {
  DIGEST_TIME_ZONE,
  DigestSettings,
  type DigestSettingsPatch,
  type EmailNotifyState,
  type EventActor,
  type Notice,
  type Notifier,
  type NotifyFlushQueue,
  type NotifyLedger,
} from "@andy/contracts";
import { EMAIL_DAILY_CAP, plainLine } from "./notify-email";
import { requireCan } from "./permissions";

/**
 * The daily Needs-you digest email (AI-558, ADR-0211): once a day, at Andy's hour in
 * `DIGEST_TIME_ZONE`, one plain-text email lists everything waiting on him across every project,
 * each line linked to the page where he settles it. Nothing pending: no email.
 *
 * Scheduling rides the email flush queue (the run watchdog's Cloud Tasks queue): one named task at
 * the next digest time, queued at start, after each run and after a settings change; the task
 * hits the email flush endpoint, which runs `runIfDue`. Each local day is claimed once in the
 * ledger (atomic), so repeat or early calls send nothing: the cap is one digest a day (ADR-0191).
 * A failed or cut-off run answers non-2xx through the endpoint, so the queue retries it.
 */

/**
 * A claim with no outcome this old was cut off (instance stopped, request timed out): a later
 * trigger may claim the day again. Longer than the flush call's 60 s deadline.
 */
export const DIGEST_CLAIM_STALE_MS = 2 * 60_000;

/** Lines a section names; the rest are counted, with a link to the inbox. */
export const DIGEST_SECTION_MAX = 25;

export type DigestItemKind =
  "ticket" | "brief" | "plan" | "interview" | "breakdown" | "review" | "merge" | "alert";

/** One thing waiting on Andy. `label` and `line` may hold agent text: made plain when sent. */
export interface DigestItem {
  kind: DigestItemKind;
  /** The project's key, e.g. "AI". */
  project: string;
  /** What it is: a ticket's `KEY: title`, "Brief", a milestone's name. */
  label: string;
  /** The ask: a question line, why it waits, how many questions are open. */
  line: string;
  /** Where Andy settles it; must be on the app's origin, else the inbox stands in. */
  link: string;
}

/** The sections in order, each with the kinds it holds. */
const SECTIONS: readonly { title: string; kinds: readonly DigestItemKind[] }[] = [
  { title: "Planning questions and drafts", kinds: ["brief", "plan", "interview", "breakdown"] },
  { title: "Tickets waiting on you", kinds: ["ticket"] },
  { title: "Milestone reviews", kinds: ["review"] },
  { title: "PRs waiting for your merge", kinds: ["merge"] },
  { title: "Security alerts", kinds: ["alert"] },
];

/** The digest's settings, with the defaults for a record stored before AI-558. */
export function digestOf(state: EmailNotifyState | null): DigestSettings {
  return state?.digest ?? DigestSettings.parse({});
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localParts(at: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** The local date, `YYYY-MM-DD`, of an instant in `timeZone`. */
export function localDay(at: Date, timeZone = DIGEST_TIME_ZONE): string {
  const p = localParts(at, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** How far `timeZone` is ahead of UTC at `ms`, in ms. */
function offsetAt(ms: number, timeZone: string): number {
  const p = localParts(new Date(ms), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant whose local time in `timeZone` is that date at `hour`:00 (DST-safe). */
function zonedInstant(year: number, month: number, day: number, hour: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour);
  const first = guess - offsetAt(guess, tz);
  // Once more at the result, in case the guess fell on the other side of a DST change.
  return new Date(guess - offsetAt(first, tz));
}

/** The next digest time strictly after `now`: today's `hour` local, or tomorrow's. */
export function nextDigestAt(now: Date, hour: number, timeZone = DIGEST_TIME_ZONE): Date {
  const p = localParts(now, timeZone);
  const today = zonedInstant(p.year, p.month, p.day, hour, timeZone);
  if (today.getTime() > now.getTime()) return today;
  const t = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return zonedInstant(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), hour, timeZone);
}

/**
 * The next time a run would send: `nextDigestAt`, or the day after when that day's digest
 * already ran (an hour changed to later the same day doesn't send twice).
 */
export function nextRunAt(digest: DigestSettings, now: Date, timeZone = DIGEST_TIME_ZONE): Date {
  const next = nextDigestAt(now, digest.hour, timeZone);
  return digest.lastDay === localDay(next, timeZone)
    ? nextDigestAt(next, digest.hour, timeZone)
    : next;
}

/** A state to change, created with the batching window's empty defaults when none is stored. */
function base(state: EmailNotifyState | null, now: Date): EmailNotifyState {
  return (
    state ?? {
      day: now.toISOString().slice(0, 10),
      sent: 0,
      overflowSent: false,
      pending: [],
      pendingExtra: 0,
      windowEndsAt: null,
    }
  );
}

export type DigestClaim =
  | { kind: "off" }
  /** Today's digest already ran. */
  | { kind: "done" }
  /** Today's is being sent by another call (claimed, no outcome yet, not stale). */
  | { kind: "busy" }
  /** Before today's hour. */
  | { kind: "early" }
  | { kind: "claimed"; day: string };

/** Claims today's digest if it is due and not yet run. Pure: runs inside a transaction. */
export function claimDigest(
  state: EmailNotifyState | null,
  now: Date,
  timeZone = DIGEST_TIME_ZONE,
): { state: EmailNotifyState; result: DigestClaim } {
  const s = base(state, now);
  const digest = digestOf(state);
  if (!digest.enabled) return { state: s, result: { kind: "off" } };
  const day = localDay(now, timeZone);
  if (digest.lastDay === day) {
    const claimedAt = digest.lastRunAt ? Date.parse(digest.lastRunAt) : 0;
    const cutOff =
      digest.lastOutcome === null && now.getTime() - claimedAt >= DIGEST_CLAIM_STALE_MS;
    if (!cutOff) {
      const busy = digest.lastOutcome === null;
      return { state: s, result: { kind: busy ? "busy" : "done" } };
    }
  }
  if (localParts(now, timeZone).hour < digest.hour) return { state: s, result: { kind: "early" } };
  const claimed = { ...digest, lastDay: day, lastOutcome: null, lastRunAt: now.toISOString() };
  return { state: { ...s, digest: claimed }, result: { kind: "claimed", day } };
}

/**
 * Records how the claimed day's run ended. A failed send gives the day back, so the next trigger
 * that day (a queue retry, the next start) tries again.
 */
export function recordDigest(
  state: EmailNotifyState | null,
  day: string,
  outcome: "sent" | "nothing" | "failed",
  now: Date,
): { state: EmailNotifyState; result: null } {
  const s = base(state, now);
  const digest = digestOf(state);
  if (digest.lastDay !== day) return { state: s, result: null };
  const lastDay = outcome === "failed" ? null : day;
  return { state: { ...s, digest: { ...digest, lastDay, lastOutcome: outcome } }, result: null };
}

/** Applies a settings change. Pure. */
export function patchDigest(
  state: EmailNotifyState | null,
  patch: DigestSettingsPatch,
  now: Date,
): { state: EmailNotifyState; result: DigestSettings } {
  const s = base(state, now);
  const digest = { ...digestOf(state), ...definedOnly(patch) };
  return { state: { ...s, digest }, result: digest };
}

const definedOnly = (patch: DigestSettingsPatch): Partial<DigestSettings> => ({
  ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
  ...(patch.hour === undefined ? {} : { hour: patch.hour }),
});

/**
 * The digest email for these items; null when there are none. Plain text: agent text is made one
 * plain line without links (`plainLine`), and only links on the app's origin are kept. The
 * subject holds counts and fixed words only.
 */
export function composeDigest(items: readonly DigestItem[], appUrl: string): Notice | null {
  if (items.length === 0) return null;
  const inbox = `${appUrl}/all/inbox`;
  const safeLink = (link: string) => (link.startsWith(`${appUrl}/`) ? link : inbox);
  const projects = new Set(items.map((i) => i.project)).size;
  const lines = [
    `${count(items.length, "thing")} ${items.length === 1 ? "waits" : "wait"} on you across ${count(projects, "project")}.`,
    "",
  ];
  for (const section of SECTIONS) {
    const inSection = items.filter((i) => section.kinds.includes(i.kind));
    if (inSection.length === 0) continue;
    lines.push(`${section.title} (${inSection.length})`, "");
    for (const item of inSection.slice(0, DIGEST_SECTION_MAX)) {
      lines.push(
        `${plainLine(item.project, 20)} · ${plainLine(item.label)}`,
        `  ${plainLine(item.line, 300)}`,
        `  ${safeLink(item.link)}`,
        "",
      );
    }
    const extra = inSection.length - DIGEST_SECTION_MAX;
    if (extra > 0) lines.push(`…and ${extra} more: ${inbox}`, "");
  }
  lines.push(`Inbox: ${inbox}`, `Change the time or turn this off: ${appUrl}/settings/email`);
  return {
    title: `andy-intelligence: ${count(items.length, "thing")} need${items.length === 1 ? "s" : ""} you today`,
    body: lines.join("\n"),
    urgency: "low",
    link: inbox,
  };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export type DigestRunOutcome = "off" | "done" | "busy" | "early" | "sent" | "nothing" | "failed";

/** The digest settings and schedule, for the settings page and MCP. */
export interface DigestStatus extends DigestSettings {
  timeZone: string;
  /** When the next digest is due; null while off. */
  nextAt: string | null;
}

export interface DailyDigestDeps {
  ledger: NotifyLedger;
  notifier: Notifier;
  /** Where the next run is queued; null: an in-process timer (local dev). */
  queue: NotifyFlushQueue | null;
  /** Everything waiting on Andy now, across projects. */
  read: () => Promise<DigestItem[]>;
  /** The app's public origin, for links. */
  appUrl: string;
  now?: () => Date;
  timeZone?: string;
}

const log = (severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) =>
  console.log(JSON.stringify({ severity, message, component: "notify-digest", ...fields }));

/** The digest's rules: when it is due, what goes in it, its settings. */
export class DailyDigest {
  private readonly now: () => Date;
  private readonly timeZone: string;
  /** Local dev only (no queue): the one pending in-process run. */
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: DailyDigestDeps) {
    this.now = deps.now ?? (() => new Date());
    this.timeZone = deps.timeZone ?? DIGEST_TIME_ZONE;
  }

  /** Sends today's digest if it is due and hasn't run; then queues the next. */
  async runIfDue(): Promise<DigestRunOutcome> {
    const now = this.now();
    const claim = await this.deps.ledger.update((s) => claimDigest(s, now, this.timeZone));
    if (claim.kind !== "claimed") {
      if (claim.kind !== "off") await this.ensureScheduled();
      return claim.kind;
    }
    let outcome: "sent" | "nothing" | "failed";
    try {
      const notice = composeDigest(await this.deps.read(), this.deps.appUrl);
      if (notice) await this.deps.notifier.notify(notice);
      outcome = notice ? "sent" : "nothing";
    } catch (err) {
      log("ERROR", "daily digest failed", { error: String(err) });
      outcome = "failed";
    }
    await this.deps.ledger.update((s) => recordDigest(s, claim.day, outcome, now));
    log("INFO", "daily digest ran", { day: claim.day, outcome });
    await this.ensureScheduled();
    return outcome;
  }

  /**
   * Sends the digest now, whatever the hour and whether today's ran (Andy's "Send digest now";
   * MCP `send_digest_now`). Owner only. Counts toward the Needs-you email cap (20 a UTC day, as
   * a test send), so a looping caller can't send without bound; a failed send gives it back.
   */
  async sendNow(
    by: EventActor,
  ): Promise<{ sent: true; items: number } | { sent: false; reason: string }> {
    requireCan(by, "send_test_email", null);
    const items = await this.deps.read();
    const notice = composeDigest(items, this.deps.appUrl);
    if (!notice) return { sent: false, reason: "nothing is waiting on you, so no digest was sent" };
    const now = this.now();
    const day = now.toISOString().slice(0, 10);
    const allowed = await this.deps.ledger.update((state) => {
      const s = base(state, now);
      const sent = s.day === day ? s.sent : 0;
      if (sent >= EMAIL_DAILY_CAP) return { state: s, result: false };
      const rolled = s.day === day ? s : { ...s, day, sent: 0, overflowSent: false };
      return { state: { ...rolled, sent: sent + 1 }, result: true };
    });
    if (!allowed) {
      return { sent: false, reason: `today's ${EMAIL_DAILY_CAP} emails are used; try tomorrow` };
    }
    try {
      await this.deps.notifier.notify(notice);
    } catch (err) {
      await this.deps.ledger.update((state) => {
        const s = base(state, now);
        const back = s.day === day ? { ...s, sent: Math.max(0, s.sent - 1) } : s;
        return { state: back, result: null };
      });
      throw err;
    }
    return { sent: true, items: items.length };
  }

  async status(): Promise<DigestStatus> {
    return this.statusOf(digestOf(await this.deps.ledger.get()));
  }

  /** Changes the settings (owner only) and queues the next run at the new hour. */
  async update(patch: DigestSettingsPatch, by: EventActor): Promise<DigestStatus> {
    requireCan(by, "change_email_settings", null);
    const now = this.now();
    const digest = await this.deps.ledger.update((s) => patchDigest(s, patch, now));
    log("INFO", "daily digest settings changed", { enabled: digest.enabled, hour: digest.hour });
    await this.ensureScheduled();
    return this.statusOf(digest);
  }

  /**
   * Queues the next run (idempotent per time). Never throws: a lost queue only delays the digest
   * to the next start or settings change, and the day's claim keeps any run to one email.
   */
  async ensureScheduled(): Promise<void> {
    try {
      const digest = digestOf(await this.deps.ledger.get());
      if (!digest.enabled) return;
      const at = nextRunAt(digest, this.now(), this.timeZone);
      if (this.deps.queue) return await this.deps.queue.schedule(at.toISOString());
      const ms = at.getTime() - this.now().getTime();
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.runIfDue().catch(() => {}), ms);
      this.timer.unref();
    } catch (err) {
      log("ERROR", "daily digest not queued; the next start or settings change queues it", {
        error: String(err),
      });
    }
  }

  private statusOf(digest: DigestSettings): DigestStatus {
    const nextAt = digest.enabled
      ? nextRunAt(digest, this.now(), this.timeZone).toISOString()
      : null;
    return { ...digest, timeZone: this.timeZone, nextAt };
  }
}
