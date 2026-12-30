import {
  PUSH_GROUP_ITEMS_MAX,
  PushCategory,
  type PushGroupItem,
  type PushSendState,
  type PushSettings,
} from "@andy/contracts";

/**
 * Push policy (M7.8, ADR-0052, ADR-0115 Q3 and Q4). Pure rules for one push: what it says, whether
 * the user's settings let it through, and the hourly and daily caps (ADR-0028). M7.13's notifier
 * runs `takePushSlot` inside `PushSubscriptionStore.updateSendState`, so concurrent sends can't
 * both pass a cap. No I/O here.
 */

/** Pushes per UTC hour and per UTC day, the "more waiting" pushes excluded (ADR-0115 Q3). */
export const PUSH_HOURLY_CAP = 6;
export const PUSH_DAILY_CAP = 30;

/** Default quiet hours, used until the user saves settings (ADR-0115 Q3). */
export const PUSH_DEFAULT_QUIET_START = "22:00";
export const PUSH_DEFAULT_QUIET_END = "07:00";
/** Placeholder until Andy names his time zone (ADR-0115 Q3); his saved settings override it. */
export const PUSH_DEFAULT_TIME_ZONE = "UTC";

/**
 * What happened, one level finer than `PushCategory`: quota warn and quota pause share the
 * `quota` toggle, but only a pause breaks through quiet hours (ADR-0115 Q3).
 */
export type PushKind =
  | "question_asked"
  | "plan_waiting"
  | "pr_waiting"
  | "run_failed"
  | "quota_warn"
  | "quota_paused"
  | "release_ready"
  | "dev_verification"
  /** AI-793: a ticket flagged for a cause that is no question, plan, PR or failure (a to-do). */
  | "needs_you"
  /** AI-1363: a ticket that stops all work (a red main, failed deploy or platform fix). */
  | "blocks_all_work";

const KINDS: Record<PushKind, { category: PushCategory; phrase: string }> = {
  question_asked: { category: "question_asked", phrase: "Question waiting" },
  needs_you: { category: "question_asked", phrase: "Needs you" },
  plan_waiting: { category: "plan_waiting", phrase: "Plan waiting" },
  pr_waiting: { category: "pr_waiting", phrase: "PR waiting" },
  run_failed: { category: "run_failed", phrase: "Run failed" },
  quota_warn: { category: "quota", phrase: "Quota running low" },
  quota_paused: { category: "quota", phrase: "Auto-build paused for quota" },
  release_ready: { category: "release_ready", phrase: "Release ready" },
  dev_verification: { category: "dev_verification", phrase: "Dev verification finished" },
  blocks_all_work: { category: "run_failed", phrase: "Blocking all work" },
};

/** Kinds that still push inside quiet hours. */
const BREAKS_QUIET: ReadonlySet<PushKind> = new Set(["quota_paused", "blocks_all_work"]);

export const pushCategoryOf = (kind: PushKind): PushCategory => KINDS[kind].category;

/** The "more waiting" push sent once per capped window. */
export const PUSH_OVERFLOW_PHRASE = "More items need you";
const INBOX_PATH = "/all/inbox";

/**
 * One thing to push. Only structured fields: there is no place for a ticket title, question
 * text or run output, so agent-written text can't reach a lock screen (ADR-0115 Q4).
 */
export interface PushNotice {
  kind: PushKind;
  /** Project key, e.g. "AI"; null for a notice about every project (the quota pause, AI-1368). */
  projectKey: string | null;
  /** Ticket key, e.g. "AI-150"; null for project-wide notices (quota, release). */
  ticketKey: string | null;
  /** Same-origin path the tap opens, e.g. "/p/ai/t/AI-150". */
  path: string;
}

/** What the sender (M7.9) encrypts and delivers. */
export interface PushPayload {
  title: string;
  body: string;
  /** Absolute URL on the app's own origin. */
  link: string;
  /** Lets the device replace an older push about the same item. */
  tag: string;
}

const PROJECT_KEY = /^[A-Z][A-Z0-9]{0,9}$/;
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/;
/** A plain path: no scheme, no `//` host, no backslash, no control or space characters. */
const SAFE_PATH = /^\/(?!\/)[A-Za-z0-9\-._~/?=&%]*$/;

/** `appUrl` + `path`, refused unless it stays on `appUrl`'s origin. */
function sameOriginLink(appUrl: string, path: string): string {
  if (!SAFE_PATH.test(path)) throw new Error(`push path is not a plain same-origin path: ${path}`);
  const origin = new URL(appUrl).origin;
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new Error(`push link leaves ${origin}`);
  return url.toString();
}

/**
 * The push for one notice: "AI-150 · Question waiting", body "Project AI" ("All projects" with
 * no project key). Keys are checked
 * against their formats, so nothing free-form gets in.
 */
export function buildPushPayload(notice: PushNotice, appUrl: string): PushPayload {
  if (notice.projectKey !== null && !PROJECT_KEY.test(notice.projectKey)) {
    throw new Error("push needs a project key or null");
  }
  if (notice.ticketKey !== null && !TICKET_KEY.test(notice.ticketKey)) {
    throw new Error("push needs a ticket key or null");
  }
  const phrase = KINDS[notice.kind].phrase;
  return {
    title: notice.ticketKey ? `${notice.ticketKey} · ${phrase}` : phrase,
    body: notice.projectKey ? `Project ${notice.projectKey}` : "All projects",
    link: sameOriginLink(appUrl, notice.path),
    tag: `${notice.kind}:${notice.ticketKey ?? notice.projectKey ?? "all"}`,
  };
}

/** The once-per-window push that replaces everything over a cap. */
export function buildOverflowPayload(appUrl: string): PushPayload {
  return {
    title: PUSH_OVERFLOW_PHRASE,
    body: "Open the inbox",
    link: sameOriginLink(appUrl, INBOX_PATH),
    tag: "overflow",
  };
}

/**
 * AI-1363: the grouped push. Fixed words and a count only: "3 things need you", a tap opens the
 * inbox. The tag lets a newer group replace an older one on the device.
 */
export function buildGroupPayload(count: number, appUrl: string): PushPayload {
  if (!Number.isInteger(count) || count < 1) throw new Error("a group push needs a count");
  return {
    title: count === 1 ? "1 thing needs you" : `${count} things need you`,
    body: "Open the inbox",
    link: sameOriginLink(appUrl, INBOX_PATH),
    tag: "needs-you-group",
  };
}

/** Settings for a user who hasn't saved any: default quiet hours, every category on. */
export function defaultPushSettings(uid: string, now: Date): PushSettings {
  return {
    uid,
    quietHours: {
      start: PUSH_DEFAULT_QUIET_START,
      end: PUSH_DEFAULT_QUIET_END,
      timeZone: PUSH_DEFAULT_TIME_ZONE,
    },
    enabledCategories: [...PushCategory.options],
    updatedAt: now.toISOString(),
  };
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Minutes since local midnight at `now` in `timeZone`; follows daylight-saving changes. */
function localMinutes(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return get("hour") * 60 + get("minute");
}

/** Inside quiet hours: from `start` (included) to `end` (excluded), wrapping midnight. */
export function inQuietHours(quiet: PushSettings["quietHours"], now: Date): boolean {
  if (!quiet) return false;
  const start = minutes(quiet.start);
  const end = minutes(quiet.end);
  if (start === end) return false;
  const m = localMinutes(now, quiet.timeZone);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

export type PushGate = "allowed" | "disabled" | "quiet_hours";

/**
 * Whether the user's settings let this kind through now. A disabled category sends nothing;
 * quiet hours drop everything but a quota pause (dropped, not delayed: the inbox and email
 * keep it). Null settings: the defaults.
 */
export function pushGate(
  kind: PushKind,
  settings: PushSettings | null,
  uid: string,
  now: Date,
): PushGate {
  const s = settings ?? defaultPushSettings(uid, now);
  if (!s.enabledCategories.includes(pushCategoryOf(kind))) return "disabled";
  if (!BREAKS_QUIET.has(kind) && inQuietHours(s.quietHours, now)) return "quiet_hours";
  return "allowed";
}

const utcHour = (now: Date) => now.toISOString().slice(0, 13);
const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/** A new UTC hour or day starts its count and its overflow flag again. */
function rollWindows(state: PushSendState | null, uid: string, now: Date): PushSendState {
  const hour = utcHour(now);
  const day = utcDay(now);
  const s = state ?? {
    uid,
    hour,
    sentThisHour: 0,
    hourOverflowSent: false,
    day,
    sentToday: 0,
    dayOverflowSent: false,
  };
  return {
    ...s,
    ...(s.hour === hour ? {} : { hour, sentThisHour: 0, hourOverflowSent: false }),
    ...(s.day === day ? {} : { day, sentToday: 0, dayOverflowSent: false }),
  };
}

/**
 * `send`: push it. `overflow`: push the "more waiting" push instead (once per capped window).
 * `held`: push nothing; the inbox and email still have it.
 */
export type PushSlot =
  | { kind: "send" }
  | { kind: "overflow"; cap: "hour" | "day" }
  | { kind: "held"; cap: "hour" | "day" };

/**
 * Takes a slot under the hourly and daily caps. Pure: pass it to
 * `PushSubscriptionStore.updateSendState`. The daily cap is checked first, so a full day never
 * sends an hourly overflow.
 */
export function takePushSlot(
  state: PushSendState | null,
  uid: string,
  now: Date,
): { state: PushSendState; result: PushSlot } {
  const s = rollWindows(state, uid, now);
  if (s.sentToday >= PUSH_DAILY_CAP) {
    if (s.dayOverflowSent) return { state: s, result: { kind: "held", cap: "day" } };
    return { state: { ...s, dayOverflowSent: true }, result: { kind: "overflow", cap: "day" } };
  }
  if (s.sentThisHour >= PUSH_HOURLY_CAP) {
    if (s.hourOverflowSent) return { state: s, result: { kind: "held", cap: "hour" } };
    return { state: { ...s, hourOverflowSent: true }, result: { kind: "overflow", cap: "hour" } };
  }
  return {
    state: { ...s, sentThisHour: s.sentThisHour + 1, sentToday: s.sentToday + 1 },
    result: { kind: "send" },
  };
}

/**
 * AI-1363: how long flagged items wait before one grouped push. Long enough for Autopilot's pass
 * (queued within a minute or two of the flag) to settle what it takes, so those never push.
 */
export const PUSH_GROUP_WINDOW_MS = 10 * 60_000;
/** A window's own tick may arrive this early (the queue's slack) and still count as its end. */
const GROUP_EARLY_SLACK_MS = 60_000;

export type GroupAdd =
  | { kind: "opened"; endsAt: string }
  | { kind: "queued" }
  | { kind: "duplicate" }
  /**
   * The window already holds `PUSH_GROUP_ITEMS_MAX` items and this one is not among them: it
   * was not added, so the caller must announce it another way (the per-item email).
   * `overdue`: the window has also ended and no tick took it.
   */
  | { kind: "full"; overdue: boolean }
  /** The window ended and no tick took it (a lost flush): take it now. */
  | { kind: "overdue" };

const sameItem = (a: PushGroupItem, b: PushGroupItem) =>
  a.projectId === b.projectId && a.ticketId === b.ticketId && a.item === b.item;

/** Puts an item in the user's grouping window, opening one if none is open. Pure. */
export function addToGroup(
  state: PushSendState | null,
  uid: string,
  item: PushGroupItem,
  now: Date,
): { state: PushSendState; result: GroupAdd } {
  const s = rollWindows(state, uid, now);
  const group = s.group;
  if (!group) {
    const endsAt = new Date(now.getTime() + PUSH_GROUP_WINDOW_MS).toISOString();
    return {
      state: { ...s, group: { endsAt, items: [item] } },
      result: { kind: "opened", endsAt },
    };
  }
  const overdue = Date.parse(group.endsAt) <= now.getTime();
  const known = group.items.some((i) => sameItem(i, item));
  const full = group.items.length >= PUSH_GROUP_ITEMS_MAX;
  if (full && !known) return { state: s, result: { kind: "full", overdue } };
  const next = known ? s : { ...s, group: { ...group, items: [...group.items, item] } };
  if (overdue) return { state: next, result: { kind: "overdue" } };
  return { state: next, result: { kind: known ? "duplicate" : "queued" } };
}

export type GroupTake =
  { kind: "none" } | { kind: "early"; endsAt: string } | { kind: "due"; items: PushGroupItem[] };

/** Empties the user's window if it has ended (within the queue's slack). Pure. */
export function takeDueGroup(
  state: PushSendState | null,
  uid: string,
  now: Date,
): { state: PushSendState; result: GroupTake } {
  const s = rollWindows(state, uid, now);
  const group = s.group;
  if (!group) return { state: s, result: { kind: "none" } };
  if (Date.parse(group.endsAt) > now.getTime() + GROUP_EARLY_SLACK_MS) {
    return { state: s, result: { kind: "early", endsAt: group.endsAt } };
  }
  // Built without the key, not with it undefined: stores refuse undefined fields.
  const rest: PushSendState = { ...s };
  delete rest.group;
  return { state: rest, result: { kind: "due", items: group.items } };
}
