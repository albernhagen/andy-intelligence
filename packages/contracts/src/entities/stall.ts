import { z } from "zod";
import { Id, Stage, Timestamp } from "./common";

/**
 * A stall (AI-987): an open ticket, or its open PR, that nothing is moving. No agent task runs or
 * is queued for it, no dated wait resumes it on its own, and it isn't waiting only for Andy's
 * merge, yet it has been idle past the stall threshold. AI-988: the stall repair after each check
 * starts the matching automatic step or files a platform fix, and records what it did (`action`).
 */

/** Ready tickets one stall lists as blocked behind it (ADR-0028); the rest are left out. */
export const STALL_BLOCKED_MAX = 50;

/**
 * What the stall repair did about a stall (AI-988). `started`: it started `step`; `filed`: no step
 * fitted, the step was refused or the daily cap was reached, so it filed (or reused) platform fix
 * `fixKey` and the ticket waits on it; `flagged`: the ticket waits in Needs-you (already, or past
 * the platform fix cap). `note`: one plain line saying why.
 */
export const StallActionKind = z.enum(["started", "filed", "flagged"]);
export type StallActionKind = z.infer<typeof StallActionKind>;
export const StallStep = z.enum(["refine", "build", "sync"]);
export type StallStep = z.infer<typeof StallStep>;
export const StallAction = z.object({
  kind: StallActionKind,
  step: StallStep.nullable(),
  fixKey: z.string().min(1).max(100).nullable(),
  note: z.string().max(300),
  at: Timestamp,
});
export type StallAction = z.infer<typeof StallAction>;

/** How a stall's step is named to Andy. */
export const STALL_STEP_WORDS: Record<StallStep, string> = {
  refine: "refine",
  build: "build",
  sync: "update from main",
};

const STALL_STAGE_WORDS: Partial<Record<Stage, string>> = {
  in_progress: "In progress",
  ready_for_review: "In review",
  verifying: "Post-deploy check",
};

/** A stalled ticket's stage as Andy reads it. */
export const stallStageText = (stage: Stage): string => STALL_STAGE_WORDS[stage] ?? stage;

/** How the dashboard and the daily digest say what was done about a stall (AI-988). */
export function stallActionText(action: StallAction | null): string {
  if (!action) return "Nothing done yet";
  if (action.kind === "started") return `Started its ${STALL_STEP_WORDS[action.step ?? "build"]}`;
  if (action.kind === "filed") return `Waits on platform fix ${action.fixKey ?? ""}`.trim();
  return "Flagged in Needs-you";
}

/**
 * The repair ladder (AI-1065): the steps the hourly open PR pass tries, in order, on a stall with
 * an open PR, each at most once per stall, before anything is raised to Andy.
 * `update_from_main`: a red PR whose failing checks main has since fixed takes main in;
 * `fix`: a fix task; `fresh_build`: the PR closes and one build starts from main (AI-866);
 * `release_lease`: its file lease is dropped, so the tickets held behind it can build.
 */
export const LadderStep = z.enum(["update_from_main", "fix", "fresh_build", "release_lease"]);
export type LadderStep = z.infer<typeof LadderStep>;
export const LADDER_STEPS: readonly LadderStep[] = LadderStep.options;

/** `started`: the step ran; `skipped`: it didn't fit; `failed`: it was tried and failed. */
export const LadderOutcome = z.enum(["started", "skipped", "failed"]);
export type LadderOutcome = z.infer<typeof LadderOutcome>;

export const LadderRung = z.object({
  step: LadderStep,
  outcome: LadderOutcome,
  /** One plain line: what happened, or why it was skipped or failed. */
  note: z.string().max(300),
  at: Timestamp,
});
export type LadderRung = z.infer<typeof LadderRung>;

/** The steps run on one stall, oldest first; `stallSince` is that stall's `firstSeenAt`. */
export const StallLadder = z.object({
  stallSince: Timestamp,
  rungs: z.array(LadderRung).max(LADDER_STEPS.length),
  /** When a pass last found the next step held by quota (AI-1502); absent once a step runs. */
  heldAt: Timestamp.optional(),
});
export type StallLadder = z.infer<typeof StallLadder>;

/** The stall's current ladder: null when none ran, or the one stored is from an earlier stall. */
export const ladderOf = (stall: Pick<Stall, "ladder" | "firstSeenAt">): StallLadder | null =>
  stall.ladder && stall.ladder.stallSince === stall.firstSeenAt ? stall.ladder : null;

/** The same ladder state, for the compare-and-set write (`StallStore.writeLadder`). */
export function sameLadder(a: StallLadder | null, b: StallLadder | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.stallSince === b.stallSince &&
    a.heldAt === b.heldAt &&
    a.rungs.length === b.rungs.length &&
    a.rungs.every((r, i) => {
      const o = b.rungs[i];
      return (
        o !== undefined &&
        r.step === o.step &&
        r.outcome === o.outcome &&
        r.at === o.at &&
        r.note === o.note
      );
    })
  );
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
   * AI-988: the last thing the stall repair did for this ticket; null: nothing yet. Kept when the
   * stall closes and opens again, so its cooldown holds for a ticket that stalls repeatedly.
   */
  action: StallAction.nullable().default(null),
  /**
   * AI-1065: the repair ladder's steps on this stall; null: none yet. A stall that closes and
   * opens again starts with an empty ladder (`ladderOf` checks `stallSince`).
   */
  ladder: StallLadder.nullable().default(null),
});
export type Stall = z.infer<typeof Stall>;

/** Stalls the dashboard and the digest list by name per project (ADR-0028); the rest are counted. */
export const STALL_LINES_MAX = 10;

/** One open stall as the dashboard and the digest list it (AI-988): which ticket, what was done. */
export const StallLine = z.object({
  ticketKey: z.string().min(1).max(100),
  stage: Stage,
  action: StallAction.nullable(),
});
export type StallLine = z.infer<typeof StallLine>;

/** The open stalls' lines, oldest first, at most `STALL_LINES_MAX`. */
export function stallLinesOf(stalls: readonly Stall[]): StallLine[] {
  return [...stalls]
    .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))
    .slice(0, STALL_LINES_MAX)
    .map((s) => ({ ticketKey: s.ticketKey, stage: s.stage, action: s.action ?? null }));
}

/** What one stall check found for a ticket; the store adds the times and the open state. */
export type FoundStall = Pick<
  Stall,
  "ticketId" | "ticketKey" | "stage" | "prNumber" | "idleSince" | "blocked"
>;

/**
 * The records one check writes, from the open stalls before it (shared by every `StallStore`):
 * each found stall open (a known one keeps its first-seen time), and each other open stall
 * closed at `now`, unless its ticket is in `unjudged` (a read cap stopped the check first).
 * `before.known`: the stored records (open or closed) of the found tickets, whose `action`
 * carries over (AI-988); the open ones when absent.
 */
export function recordedStalls(
  projectId: string,
  stored: { open: readonly Stall[]; known?: readonly Stall[] },
  found: readonly FoundStall[],
  unjudged: readonly string[],
  now: string,
): Stall[] {
  const { open, known = stored.open } = stored;
  const before = new Map(open.map((s) => [s.ticketId, s]));
  const acted = new Map(known.map((s) => [s.ticketId, s.action ?? null]));
  const laddered = new Map(known.map((s) => [s.ticketId, s.ladder ?? null]));
  const stalled = new Set(found.map((f) => f.ticketId));
  const kept = new Set(unjudged);
  const closed = open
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
    action: acted.get(f.ticketId) ?? null,
    // A stall that stays open keeps its ladder. One that opens again starts a new one
    // (`ladderOf` ignores a ladder from an earlier stall), but the old steps stay stored, so the
    // ladder's hourly cap on starts still counts them.
    ladder: before.get(f.ticketId)?.ladder ?? laddered.get(f.ticketId) ?? null,
  }));
  return [...closed, ...current];
}
