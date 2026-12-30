import {
  DIGEST_MAX_FAILURES,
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
import type { NeedsYouDecision, NeedsYouDecisions } from "./needs-you-decisions";
import { NEEDS_YOU_GROUPS, type NeedsYouGroup } from "./needs-you-group";
import { EMAIL_DAILY_CAP, LINE_LONG, plainLine } from "./notify-email";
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
/** A run's reads and send must end within this, well before a claim goes stale. */
export const DIGEST_RUN_TIMEOUT_MS = 45_000;
/**
 * The decisions read's own time box (AI-1052), well inside the run's: a slow read leaves the
 * decisions out instead of timing out the whole digest.
 */
export const DIGEST_DECISIONS_TIMEOUT_MS = 20_000;
/** After a failed send, the next try is queued this much later (up to `DIGEST_MAX_FAILURES`). */
export const DIGEST_RETRY_MS = 15 * 60_000;

/** Send digest now calls a minute per instance; checked before any read (security review). */
export const DIGEST_SEND_NOW_PER_MINUTE = 5;

/** Lines a section names; the rest are counted, with a link to the inbox. */
export const DIGEST_SECTION_MAX = 25;

export type DigestItemKind =
  | "ticket"
  | "breakdown"
  | "system-review"
  | "summary"
  | "autopilot"
  /** A project's weekly Needs-you report (AI-864): on the report day only. */
  | "needs-you-week"
  /** A project's What changed over the last 24 hours (AI-794): news. */
  | "changes"
  | "merge"
  | "alert"
  /** A halting blocker with no row of its own (AI-901): listed first. */
  | "blocker";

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
  /** A weekly summary's line (AI-593): marked named once the digest is sent. */
  summary?: { projectId: string; week: string };
  /**
   * A ticket's kind of ask (AI-683, `needsYouGroupOf`); missing: a question to answer. Any other
   * item's group overrides its kind's: a merge that fixes a red main is `critical` (AI-901).
   */
  group?: NeedsYouGroup;
  /** An Autopilot choice's Undo (AI-721): Settings → Automation. */
  undo?: string;
  /** A weekly summary's week of product and tech changes (AI-784), one plain line each. */
  extra?: readonly string[];
  /** Further lines under the item (AI-864: the weekly report's counts per cause). */
  details?: readonly string[];
  /**
   * Its inbox row's id (a ticket's id, a review row's id): a judgement decision naming it under
   * Decide first carries its line there, and its section leaves it out (AI-1379).
   */
  rowId?: string;
}

/** The group a non-ticket item is listed under (AI-683): the inbox's own. */
const KIND_GROUP: Record<Exclude<DigestItemKind, NewsKind | "ticket">, NeedsYouGroup> = {
  breakdown: "decide",
  "system-review": "security",
  merge: "merge",
  alert: "security",
  blocker: "critical",
};

/** Items that are news, not asks: never counted as waiting (AI-593, AI-721, AI-864). */
type NewsKind = "summary" | "autopilot" | "needs-you-week" | "changes";
const NEWS_KINDS: ReadonlySet<DigestItemKind> = new Set<NewsKind>([
  "summary",
  "autopilot",
  "needs-you-week",
  "changes",
]);
const isNews = (i: DigestItem) => NEWS_KINDS.has(i.kind);

/**
 * An item's section: its ask's group, as the inbox groups it; a weekly summary, Autopilot's
 * choices and the weekly Needs-you report are news.
 */
function sectionOf(i: DigestItem): NeedsYouGroup | NewsKind {
  const kind = i.kind;
  if (kind === "summary" || kind === "autopilot" || kind === "needs-you-week" || kind === "changes")
    return kind;
  return kind === "ticket" ? (i.group ?? "decide") : (i.group ?? KIND_GROUP[kind]);
}

/**
 * The sections in order (AI-683): the inbox's groups, quick asks first and the platform's own
 * problems last, then the week's news.
 */
const SECTIONS: readonly { id: NeedsYouGroup | NewsKind; title: string }[] = [
  ...NEEDS_YOU_GROUPS.map((g) => ({ id: g.id, title: g.title })),
  // AI-721: what Autopilot chose for Andy in the last 24 hours, each with its Undo.
  { id: "autopilot", title: "Autopilot's choices in the last 24 hours" },
  // AI-593: news, not an ask: named once, the day after it is written.
  { id: "summary", title: "Weekly state of the system" },
  // AI-864: Needs-you rows of the last 7 days per project, by cause and by who settles them.
  { id: "needs-you-week", title: "Needs-you this week" },
  // AI-794: merged release notes of the last 24 hours per project, Product and Tech.
  { id: "changes", title: "What changed in the last 24 hours" },
];

/** A decision's line in the email: its key and title, or a routine cluster's count. */
const decisionLine = (d: NeedsYouDecision) =>
  d.label ? `${plainLine(d.label, 40)}: ${plainLine(d.text)}` : plainLine(d.text);

/** What a decision reaches, in a few words: "3 rows · 2 projects · unblocks 4 tickets". */
function decisionReach(d: NeedsYouDecision): string | null {
  const parts = [
    ...(d.count > 1 ? [count(d.count, "row")] : []),
    ...(d.projects > 1 ? [count(d.projects, "project")] : []),
    ...(d.unblocks > 0 ? [`unblocks ${count(d.unblocks, "ticket")}`] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The decisions the digest opens with (AI-1052), each linked to its first row in the inbox
 * (`?item=`), then one line counting the rest. A judgement decision whose item the digest holds
 * carries that item's ask line, so it says what to do (AI-1379); `listed` collects those items,
 * which their sections then leave out: nothing is listed twice.
 */
function decisionLines(
  decisions: NeedsYouDecisions,
  items: readonly DigestItem[],
  links: { appUrl: string; inbox: string; safeLink: (link: string) => string },
  listed: Set<DigestItem>,
): string[] {
  const { appUrl, inbox, safeLink } = links;
  if (decisions.shown.length === 0) return [];
  const lines = ["Decide first", ""];
  for (const [i, d] of decisions.shown.entries()) {
    const first = d.rows[0];
    // AI-1331: a row decided on its own page (a doc fix, a plan change) links there.
    const link = d.href
      ? `${appUrl}${d.href}`
      : first
        ? `${inbox}?item=${encodeURIComponent(first.id)}`
        : inbox;
    const reach = decisionReach(d);
    const item = d.kind === "judgement" ? itemOf(d, items) : null;
    if (item) listed.add(item);
    lines.push(
      `${i + 1}. ${d.halting ? "Blocking all work: " : ""}${decisionLine(d)}`,
      ...(item ? itemLines(item) : []),
      ...(reach ? [`  ${reach}`] : []),
      `  ${safeLink(link)}`,
      "",
    );
  }
  if (decisions.more > 0)
    lines.push(`…and ${count(decisions.more, "more decision")}: ${inbox}`, "");
  return lines;
}

/** An item's ask line and the lines under it (a rollout's per-project causes, AI-1058). */
const itemLines = (item: DigestItem) => [
  `  ${plainLine(item.line, LINE_LONG)}`,
  ...(item.extra ?? []).map((line) => `  ${plainLine(line, LINE_LONG)}`),
  ...(item.details ?? []).map((d) => `  ${plainLine(d, LINE_LONG)}`),
];

/** The ask item a one-row decision names, matched by its inbox row's id. */
function itemOf(d: NeedsYouDecision, items: readonly DigestItem[]): DigestItem | null {
  if (d.rows.length > 1) return null;
  const ids = new Set(d.rows.map((r) => r.id));
  if (ids.size === 0 && d.id.startsWith("row:")) ids.add(d.id.slice("row:".length));
  return items.find((i) => !isNews(i) && i.rowId !== undefined && ids.has(i.rowId)) ?? null;
}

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
  const retrying = digest.lastOutcome === "failed" && digest.failures < DIGEST_MAX_FAILURES;
  return !retrying && digest.lastDay === localDay(next, timeZone)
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
  | { kind: "busy"; staleAt: string }
  /** Today's failed; its own retry comes `DIGEST_RETRY_MS` after the failed run. */
  | { kind: "retry_later" }
  /** Before today's hour. */
  | { kind: "early" }
  /** `runAt` is the claim's token: only the run holding it records the outcome. */
  | { kind: "claimed"; day: string; runAt: string };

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
  const sameDay = digest.lastDay === day;
  if (sameDay) {
    const claimedAt = digest.lastRunAt ? Date.parse(digest.lastRunAt) : 0;
    const inFlight = digest.lastOutcome === null;
    if (inFlight && now.getTime() - claimedAt < DIGEST_CLAIM_STALE_MS) {
      const staleAt = new Date(claimedAt + DIGEST_CLAIM_STALE_MS).toISOString();
      return { state: s, result: { kind: "busy", staleAt } };
    }
    const retry = digest.lastOutcome === "failed" && digest.failures < DIGEST_MAX_FAILURES;
    if (!inFlight && !retry) return { state: s, result: { kind: "done" } };
    // One failure per retry cycle: a quick repeat call (the queue's own retries) waits.
    if (retry && now.getTime() - claimedAt < DIGEST_RETRY_MS) {
      return { state: s, result: { kind: "retry_later" } };
    }
  }
  if (localParts(now, timeZone).hour < digest.hour) return { state: s, result: { kind: "early" } };
  const runAt = now.toISOString();
  const claimed = {
    ...digest,
    lastDay: day,
    lastOutcome: null,
    lastRunAt: runAt,
    failures: sameDay ? digest.failures : 0,
  };
  return { state: { ...s, digest: claimed }, result: { kind: "claimed", day, runAt } };
}

/**
 * Records how the claimed run ended, if it still holds the claim (`runAt`): a cut-off run that
 * finishes after another took over changes nothing. A failure is counted; until the cap, the day
 * may be claimed again. Returns the day's failures.
 */
export function recordDigest(
  state: EmailNotifyState | null,
  claim: { day: string; runAt: string },
  outcome: "sent" | "nothing" | "failed",
  now: Date,
  /** A send that may have landed: no more tries today (no duplicate email). */
  final = false,
): { state: EmailNotifyState; result: number } {
  const s = base(state, now);
  const digest = digestOf(state);
  if (digest.lastDay !== claim.day || digest.lastRunAt !== claim.runAt) {
    return { state: s, result: digest.failures };
  }
  const failures =
    outcome !== "failed"
      ? digest.failures
      : final
        ? Math.max(digest.failures + 1, DIGEST_MAX_FAILURES)
        : digest.failures + 1;
  return {
    state: { ...s, digest: { ...digest, lastOutcome: outcome, failures } },
    result: failures,
  };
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
export function composeDigest(
  items: readonly DigestItem[],
  appUrl: string,
  /** The inbox's ranked decisions (AI-1052); null: they couldn't be read, so none lead. */
  decisions: NeedsYouDecisions | null = null,
): Notice | null {
  if (items.length === 0) return null;
  const inbox = `${appUrl}/all/inbox`;
  const safeLink = (link: string) => (link.startsWith(`${appUrl}/`) ? link : inbox);
  // Weekly summaries (AI-593) and Autopilot's choices (AI-721) are news, not asks: they never
  // count as things waiting.
  const asks = items.filter((i) => !isNews(i));
  const summaries = items.some((i) => i.kind === "summary");
  const week = items.some((i) => i.kind === "needs-you-week");
  const autopilot = items.some((i) => i.kind === "autopilot");
  const changes = items.some((i) => i.kind === "changes");
  const projects = new Set(asks.map((i) => i.project)).size;
  const lines =
    asks.length > 0
      ? [
          `${count(asks.length, "thing")} ${asks.length === 1 ? "waits" : "wait"} on you across ${count(projects, "project")}.`,
          "",
        ]
      : [
          summaries
            ? "Nothing waits on you. This week's state of the system is written."
            : autopilot
              ? "Nothing waits on you. Autopilot made choices for you."
              : week
                ? "Nothing waits on you. This week's Needs-you report is below."
                : changes
                  ? "Nothing waits on you. What changed in the last 24 hours is below."
                  : "Nothing waits on you.",
          "",
        ];
  // AI-1379: an item Decide first already lists, with its ask, is not listed again below.
  const listed = new Set<DigestItem>();
  if (asks.length > 0 && decisions)
    lines.push(...decisionLines(decisions, asks, { appUrl, inbox, safeLink }, listed));
  for (const section of SECTIONS) {
    const inSection = items.filter((i) => sectionOf(i) === section.id && !listed.has(i));
    if (inSection.length === 0) continue;
    lines.push(`${section.title} (${inSection.length})`, "");
    for (const item of inSection.slice(0, DIGEST_SECTION_MAX)) {
      lines.push(
        `${plainLine(item.project, 20)} · ${plainLine(item.label)}`,
        `  ${plainLine(item.line, LINE_LONG)}`,
        `  ${safeLink(item.link)}`,
        ...(item.extra ?? []).map((line) => `  ${plainLine(line, 300)}`),
        ...(item.details ?? []).map((d) => `  ${plainLine(d, 300)}`),
        ...(item.undo ? [`  Undo: ${safeLink(item.undo)}`] : []),
        "",
      );
    }
    const extra = inSection.length - DIGEST_SECTION_MAX;
    if (extra > 0) lines.push(`…and ${extra} more: ${inbox}`, "");
  }
  lines.push(
    `Inbox: ${inbox}`,
    `Change the time or turn this off: ${appUrl}/settings/notifications`,
  );
  return {
    title:
      asks.length > 0
        ? `andy-intelligence: ${count(asks.length, "thing")} need${asks.length === 1 ? "s" : ""} you today`
        : summaries
          ? "andy-intelligence: this week's state of the system"
          : autopilot
            ? "andy-intelligence: Autopilot's choices today"
            : week
              ? "andy-intelligence: this week's Needs-you report"
              : "andy-intelligence: nothing waits, here is what changed",
    body: lines.join("\n"),
    urgency: "low",
    link: inbox,
  };
}

/** `work`, or a rejection once `ms` pass (the work itself isn't stopped). */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export type DigestRunOutcome =
  "retry_later" | "off" | "done" | "busy" | "early" | "sent" | "nothing" | "failed";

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
  /** The inbox's ranked decisions the email leads with (AI-1052); absent: none. */
  decisions?: () => Promise<NeedsYouDecisions>;
  /** After a digest is sent, with its items (AI-593: weekly summaries named once). Never fails it. */
  sent?: (items: readonly DigestItem[]) => Promise<void>;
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
  /** This instance's recent Send digest now calls (ms), for the per-minute bound. */
  private sendTimes: number[] = [];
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
    if (claim.kind === "busy") {
      // If that run was cut off, its claim goes stale: try again then.
      await this.queueAt(claim.staleAt);
      return "busy";
    }
    if (claim.kind !== "claimed") {
      if (claim.kind !== "off") await this.ensureScheduled();
      return claim.kind;
    }
    let outcome: "sent" | "nothing" | "failed";
    // A send cut off by the time box may still land: it ends the day's tries (no duplicate email).
    const cut = { mayHaveSent: false };
    try {
      outcome = await this.send(() => (cut.mayHaveSent = true));
    } catch (err) {
      log("ERROR", "daily digest failed", { error: String(err), mayHaveSent: cut.mayHaveSent });
      outcome = "failed";
    }
    const failures = await this.deps.ledger.update((s) =>
      recordDigest(s, claim, outcome, now, cut.mayHaveSent),
    );
    log("INFO", "daily digest ran", { day: claim.day, outcome, failures });
    if (outcome === "failed" && failures < DIGEST_MAX_FAILURES) {
      // A later try the same day; the queue's own retries only cover a short outage.
      await this.queueAt(new Date(now.getTime() + DIGEST_RETRY_MS).toISOString());
    }
    await this.ensureScheduled();
    return outcome;
  }

  /** Queues a run at `at` (deduped per time); never throws. */
  private async queueAt(at: string): Promise<void> {
    if (!this.deps.queue) return;
    try {
      await this.deps.queue.schedule(at);
    } catch (err) {
      log("ERROR", "digest retry not queued", { at, error: String(err) });
    }
  }

  /** Read and send inside one time box; `onTimedOutSend` marks a send cut off mid-flight. */
  private async send(onTimedOutSend: () => void): Promise<"sent" | "nothing"> {
    const deadline = Date.now() + DIGEST_RUN_TIMEOUT_MS;
    const [items, decisions] = await withTimeout(
      Promise.all([this.deps.read(), this.readDecisions()]),
      DIGEST_RUN_TIMEOUT_MS,
    );
    const notice = composeDigest(items, this.deps.appUrl, decisions);
    if (!notice) return "nothing";
    const sending = this.deps.notifier.notify(notice);
    const state = { settled: false };
    void sending.then(
      () => (state.settled = true),
      () => (state.settled = true),
    );
    try {
      await withTimeout(sending, Math.max(0, deadline - Date.now()));
    } catch (err) {
      if (!state.settled) onTimedOutSend();
      throw err;
    }
    await this.afterSent(items);
    return "sent";
  }

  /**
   * Sends the digest now, whatever the hour and whether today's ran (Andy's "Send digest now";
   * MCP `send_digest_now`). Owner only. Counts toward the Needs-you email cap (20 a UTC day),
   * a failed try included, so a looping caller can't send or retry without bound.
   */
  async sendNow(
    by: EventActor,
  ): Promise<{ sent: true; items: number } | { sent: false; reason: string }> {
    requireCan(by, "send_test_email", null);
    const now = this.now();
    const day = now.toISOString().slice(0, 10);
    // Bounded before any read: a few a minute per instance, and today's email cap.
    this.sendTimes = this.sendTimes.filter((t) => now.getTime() - t < 60_000);
    if (this.sendTimes.length >= DIGEST_SEND_NOW_PER_MINUTE) {
      return { sent: false, reason: "too many sends this minute; try again in a minute" };
    }
    this.sendTimes.push(now.getTime());
    const capReached = `today's ${EMAIL_DAILY_CAP} emails are used; try tomorrow`;
    const state = await this.deps.ledger.get();
    if (state?.day === day && state.sent >= EMAIL_DAILY_CAP)
      return { sent: false, reason: capReached };
    const [items, decisions] = await Promise.all([this.deps.read(), this.readDecisions()]);
    const notice = composeDigest(items, this.deps.appUrl, decisions);
    if (!notice) return { sent: false, reason: "nothing is waiting on you, so no digest was sent" };
    const allowed = await this.deps.ledger.update((state) => {
      const s = base(state, now);
      const sent = s.day === day ? s.sent : 0;
      if (sent >= EMAIL_DAILY_CAP) return { state: s, result: false };
      const rolled = s.day === day ? s : { ...s, day, sent: 0, overflowSent: false };
      return { state: { ...rolled, sent: sent + 1 }, result: true };
    });
    if (!allowed) return { sent: false, reason: capReached };
    // A refused send keeps its slot, so repeated tries against a failing provider stay capped.
    await this.deps.notifier.notify(notice);
    await this.afterSent(items);
    return { sent: true, items: items.length };
  }

  /**
   * The decisions the email leads with; a failed read, or one past its own time box, is logged
   * and leaves them out.
   */
  private async readDecisions(): Promise<NeedsYouDecisions | null> {
    if (!this.deps.decisions) return null;
    try {
      return await withTimeout(this.deps.decisions(), DIGEST_DECISIONS_TIMEOUT_MS);
    } catch (err) {
      log("WARNING", "digest decisions left out", { error: String(err) });
      return null;
    }
  }

  /** The `sent` hook; a failure is logged, never the send's (the email went). */
  private async afterSent(items: readonly DigestItem[]): Promise<void> {
    try {
      await this.deps.sent?.(items);
    } catch (err) {
      log("WARNING", "digest sent hook failed", { error: String(err) });
    }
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
