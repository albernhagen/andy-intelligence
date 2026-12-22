import { z } from "zod";
import { Id, Stage, Timestamp } from "./common";

/**
 * A stall (AI-987): an open ticket, or its open PR, that nothing is moving. No agent task runs or
 * is queued for it, no dated wait resumes it on its own, and it isn't waiting only for Andy's
 * merge, yet it has been idle past the stall threshold. AI-988: each stall records what was done
 * about it (`action`): a step started, or a platform ticket filed that it waits on.
 */

/** Ready tickets one stall lists as blocked behind it (ADR-0028); the rest are left out. */
export const STALL_BLOCKED_MAX = 50;

/** The automatic steps a stall may start (AI-988): each reuses an existing start path. */
export const StallStep = z.enum(["build", "refine", "sync"]);
export type StallStep = z.infer<typeof StallStep>;

/**
 * What was done about a stall (AI-988). `started`: `step` started. `flagged`: no step fitted, the
 * daily cap was reached, or the start was refused (`refusal`); a platform ticket (`fixKey`) was
 * filed or reused and the stalled ticket waits on it, or, when none could be filed, the stalled
 * ticket was flagged for Andy. `note` says it in a sentence.
 */
export const StallAction = z.object({
  kind: z.enum(["started", "flagged"]),
  step: StallStep.nullable(),
  at: Timestamp,
  fixKey: z.string().min(1).max(100).nullable(),
  refusal: z.string().max(300).nullable(),
  note: z.string().min(1).max(500),
});
export type StallAction = z.infer<typeof StallAction>;

/** One stall and what was done about it, as the dashboard and the digest show it (AI-988). */
export const StallDone = z.object({
  ticketKey: z.string().min(1).max(100),
  /** What was done, in a few words; "Nothing yet" before the first action. */
  done: z.string().min(1).max(500),
});
export type StallDone = z.infer<typeof StallDone>;

/** Start times one stall keeps (AI-988): its 12-hour cooldown allows at most 2 in 24 hours. */
export const STALL_STARTS_KEPT = 5;

/** Stalls one dashboard row or digest lists with what was done (ADR-0028). */
export const STALL_DONE_MAX = 20;

const STEP_WORDS: Record<StallStep, string> = {
  build: "build",
  refine: "refine",
  sync: "update from main",
};

/** What was done about the stall, in a few words (AI-988). */
export function stallDoneText(action: StallAction | null): string {
  if (!action) return "Nothing yet";
  const step = STEP_WORDS[action.step ?? "build"];
  if (action.kind === "started") return `Started its ${step}`;
  const refused = action.refusal ? ` (its ${step} was refused)` : "";
  return action.fixKey
    ? `Waits on platform ticket ${action.fixKey}${refused}`
    : `Flagged for Andy${refused}`;
}

export const Stall = z.object({
  projectId: Id,
  /** The stalled ticket; one record per ticket, so the ticket's id is the record's id. */
  ticketId: Id,
  ticketKey: z.string().min(1).max(100),
  stage: Stage,
  /** Its open PR's number when the ticket has one; null otherwise. */
  prNumber: z.number().int().positive().nullable(),
  /** Its last activity found: the ticket's last change or its newest agent task. */
  idleSince: Timestamp,
  /** When a stall check first found it stalled (this time round). */
  firstSeenAt: Timestamp,
  /** When a stall check last found it stalled. */
  lastSeenAt: Timestamp,
  /** Keys of Ready tickets blocked behind it, counted under it instead of on their own. */
  blocked: z.array(z.string().min(1).max(100)).max(STALL_BLOCKED_MAX),
  /** False once a later check found it moving again, closed or merged. */
  open: z.boolean(),
  closedAt: Timestamp.nullable(),
  /**
   * AI-988: the last thing done about it; null when nothing yet. Kept when the stall closes and
   * comes back, so the cooldown holds for the ticket.
   */
  action: StallAction.nullable().default(null),
  /**
   * AI-988: when each of its newest steps started (at most `STALL_STARTS_KEPT`). A later flagged
   * action replaces `action` but not these, so the daily start cap still counts every start.
   */
  starts: z.array(Timestamp).max(STALL_STARTS_KEPT).default([]),
  /** AI-988: its newest start, or null; the store finds the day's starts by this field. */
  lastStartAt: Timestamp.nullable().default(null),
});
export type Stall = z.infer<typeof Stall>;

/**
 * The stall with `action` recorded (AI-988, shared by every `StallStore`): a `started` action
 * also adds its time to `starts` and `lastStartAt`.
 */
export function withStallAction(row: Stall, action: StallAction): Stall {
  if (action.kind !== "started") return { ...row, action: { ...action } };
  return {
    ...row,
    action: { ...action },
    starts: [...row.starts, action.at].slice(-STALL_STARTS_KEPT),
    lastStartAt: action.at,
  };
}

/** Starts at or after `since` across the stalls (AI-988: the daily start cap's count). */
export const stallStartsSince = (stalls: readonly Stall[], since: string): number => {
  const from = Date.parse(since);
  return stalls.reduce((n, s) => n + s.starts.filter((at) => Date.parse(at) >= from).length, 0);
};

/** Each stall's key and what was done about it, at most `STALL_DONE_MAX` (AI-988). */
export const stallsDone = (stalls: readonly Stall[]): StallDone[] =>
  stalls
    .slice(0, STALL_DONE_MAX)
    .map((s) => ({ ticketKey: s.ticketKey, done: stallDoneText(s.action) }));

/** What one stall check found for a ticket; the store adds the times and the open state. */
export type FoundStall = Pick<
  Stall,
  "ticketId" | "ticketKey" | "stage" | "prNumber" | "idleSince" | "blocked"
>;

/**
 * The records one check writes, from the open stalls before it (shared by every `StallStore`):
 * each found stall open (a known one keeps its first-seen time), and each other open stall
 * closed at `now`, unless its ticket is in `unjudged` (a read cap stopped the check first).
 * `known` may also hold earlier closed records of found tickets: a stall that comes back keeps
 * their last action, so its cooldown holds (AI-988).
 */
export function recordedStalls(
  projectId: string,
  known: readonly Stall[],
  found: readonly FoundStall[],
  unjudged: readonly string[],
  now: string,
): Stall[] {
  const open = known.filter((s) => s.open);
  const before = new Map(open.map((s) => [s.ticketId, s]));
  const earlier = new Map(known.map((s) => [s.ticketId, s]));
  const stalled = new Set(found.map((f) => f.ticketId));
  const kept = new Set(unjudged);
  const closing = open
    .filter((s) => !stalled.has(s.ticketId) && !kept.has(s.ticketId))
    .map((s): Stall => ({ ...s, open: false, closedAt: now }));
  const current = found.map((f): Stall => ({
    projectId,
    ticketId: f.ticketId,
    ticketKey: f.ticketKey,
    stage: f.stage,
    prNumber: f.prNumber,
    idleSince: f.idleSince,
    blocked: f.blocked.slice(0, STALL_BLOCKED_MAX),
    firstSeenAt: before.get(f.ticketId)?.firstSeenAt ?? now,
    lastSeenAt: now,
    open: true,
    closedAt: null,
    action: (before.get(f.ticketId) ?? earlier.get(f.ticketId))?.action ?? null,
    starts: (before.get(f.ticketId) ?? earlier.get(f.ticketId))?.starts ?? [],
    lastStartAt: (before.get(f.ticketId) ?? earlier.get(f.ticketId))?.lastStartAt ?? null,
  }));
  return [...closing, ...current];
}
