import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Merge queue per repo (AI-110, ADR-0150). Every control-plane merge into a repo's default branch
 * goes through its queue: at most one PR at a time is merged, the next one is synced with the
 * default branch and re-checked first. One record per repo; `version` makes each write a
 * compare-and-set, so the queue holds across API instances.
 */

/** PRs waiting per repo at most (ADR-0028); a PR past it is dropped with a Needs-you note. */
export const MERGE_QUEUE_MAX_ENTRIES = 20;
/** Blocker keys kept per entry at most (ADR-0028); more are cut. */
export const MERGE_QUEUE_MAX_BLOCKERS = 50;

/** A commit as the code host names it (the PR schema's `headSha`), capped. */
const Sha = z.string().min(1).max(100);

/** Which entry point queued the PR: the gate (build agents' PRs) or MCP `merge_pr`. */
export const MergeQueueKind = z.enum(["gate", "merge_pr"]);
export type MergeQueueKind = z.infer<typeof MergeQueueKind>;

export const MergeQueueEntry = z.object({
  projectId: z.string().min(1).max(100),
  number: z.number().int().positive().max(1_000_000_000),
  kind: MergeQueueKind,
  /** When the PR was first found clean: the queue's last tie-break (oldest first). */
  enqueuedAt: Timestamp,
  /** Who asked for the merge: `system` for the gate, the caller for `merge_pr`. */
  enqueuedBy: z
    .string()
    .regex(/^(andy|system|agent:.+|user:.+)$/)
    .max(200),
  /** The head last seen. */
  headSha: Sha,
  /** Syncs asked for while queued (one per head found behind). */
  syncs: z.number().int().nonnegative().max(1000),
  /** The head a sync was last asked for; null: none yet. */
  syncRequestedSha: Sha.nullable(),
  /** When the queue first judged it (the hold cap's start); null until then. */
  judgedSince: Timestamp.nullable(),
  /**
   * AI-388 (ADR-0157): `owner` when Andy asked from the web app, which waives the reasons the merge
   * mode keeps for him (kept and high-risk paths, the mode, his accepted label) and nothing else.
   * Null for the gate and MCP `merge_pr`. Absent in records stored before it.
   */
  approval: z.enum(["owner"]).nullable().default(null),
  /**
   * The PR's own diff Andy approved (`CodeHost.diffDigest`): the approval covers a later head only
   * while its diff is the same, so a sync of the default branch keeps it and a new change doesn't.
   */
  approvedDiff: z.string().min(1).max(200).nullable().default(null),
  /** What the queue last found it waiting for, shown to Andy (AI-388); null until judged. */
  lastNote: z.string().max(500).nullable().default(null),
  /**
   * AI-851: the PR's ticket, its blockers and its board place, as last offered; the queue's order
   * (blockers first, then urgent, then board order, `orderQueue` in the domain). Null or absent: no
   * ticket, or a record stored before.
   */
  ticketKey: z.string().min(1).max(40).nullable().optional(),
  /** The ticket's `blockedBy` keys, capped: a queued entry named here merges first. */
  blockedBy: z.array(z.string().min(1).max(100)).max(MERGE_QUEUE_MAX_BLOCKERS).optional(),
  /** The ticket's board rank (`Ticket.rank`): lower merges first. */
  rank: z.string().min(1).max(200).nullable().optional(),
  /** AI-1152: the ticket is marked Urgent, so it merges before tickets that aren't. Absent: not urgent. */
  urgent: z.boolean().optional(),
});
export type MergeQueueEntry = z.infer<typeof MergeQueueEntry>;

/** Who is judging or merging the head now, and until when (a crashed holder expires). */
export const MergeQueueLease = z.object({
  holder: z.string().min(1).max(200),
  until: Timestamp,
});
export type MergeQueueLease = z.infer<typeof MergeQueueLease>;

/**
 * The queue is held because a required check failed on the default branch's head (AI-382,
 * ADR-0154). Set when the queue first holds an entry for `main_red`, cleared when an entry is
 * judged with main not red (or the queue empties).
 */
export const MainRedHold = z.object({
  /** When the queue first held for it: the start of `MAX_MAIN_RED_HOLD_MS`. */
  since: Timestamp,
  /** The failing required checks, as last read. */
  checks: z.array(z.string().min(1).max(256)).max(20),
  /** When the one Needs-you note past the cap was raised; null: not yet. */
  raisedAt: Timestamp.nullable(),
  /**
   * The default branch's tip last judged red: a completed check run on it wakes the held queue.
   * Null: not known (any completed check run wakes it).
   */
  sha: z.string().min(1).max(64).nullable().default(null),
});
export type MainRedHold = z.infer<typeof MainRedHold>;

/**
 * The fix ticket a round that failed again filed (AI-615, ADR-0225): its project and key, and
 * whether the "main recovered" note was written once main went green without it.
 */
export const MainFixTicket = z.object({
  projectId: z.string().min(1).max(100),
  ticketId: z.string().min(1).max(100),
  key: z.string().min(1).max(40),
  /** Main went green and the ticket got its "main recovered" comment. */
  recovered: z.boolean().default(false),
});
export type MainFixTicket = z.infer<typeof MainFixTicket>;

/**
 * The one re-run round of a red default branch's failed required checks (AI-595): one round per
 * tip commit, so one re-run per check per commit. Kept apart from `mainRed` (a running re-run
 * releases the hold), and replaced only by a round on a newer tip.
 */
export const MainRerun = z.object({
  /** The default branch's tip the checks were re-run on. */
  sha: z.string().min(1).max(64),
  /** The failed required checks a re-run was started for. */
  checks: z.array(z.string().min(1).max(256)).max(20),
  /**
   * The failed check runs the re-runs replace: a listing that still shows them hasn't caught up
   * with the re-run, so they never count as its result.
   */
  ids: z.array(z.number().int().positive()).max(100).default([]),
  /** When the re-runs were started. */
  at: Timestamp,
  /**
   * `running`: no verdict yet, so nothing merges onto that tip; `passed`: green only on the
   * re-run (a flaky check, a ticket filed); `failed`: red again, the queue holds as before.
   */
  outcome: z.enum(["running", "passed", "failed"]),
  /** AI-615: the fix ticket a `failed` round filed; null: none (yet, capped, or none due). */
  fix: MainFixTicket.nullable().default(null),
  /** AI-615: tries at filing the fix (a failed filing is retried, at most 3 times). */
  fixTries: z.number().int().nonnegative().max(100).default(0),
  /** When the last try at filing the fix was claimed; null: never. */
  fixTriedAt: Timestamp.nullable().default(null),
});
export type MainRerun = z.infer<typeof MainRerun>;

/**
 * AI-726 (ADR-0251): the fix ticket a failed deploy on the default branch filed, kept on the
 * repo's queue record so a later deploy's result reads one record, not the project's tickets.
 * `ticketId` null: a filing is claimed (at `at`) and not done yet; a claim older than
 * `DEPLOY_FIX_CLAIM_MS` may be taken over.
 */
export const DeployFix = z.object({
  projectId: z.string().min(1).max(100),
  ticketId: z.string().min(1).max(100).nullable(),
  key: z.string().min(1).max(40).nullable(),
  /** The failed deploy run that filed it, or last claimed the filing. */
  runId: z.string().min(1).max(40),
  at: Timestamp,
  /** A later deploy succeeded and the ticket got its one note. */
  recovered: z.boolean().default(false),
});
export type DeployFix = z.infer<typeof DeployFix>;

/**
 * AI-1578 (ADR-0795): the merges into the default branch that count as one batch, each soon after
 * the one before. Updates from main wait for the batch to end (the domain's `merge-batch.ts`).
 */
export const MergeBatch = z.object({
  firstMergeAt: Timestamp,
  lastMergeAt: Timestamp,
});
export type MergeBatch = z.infer<typeof MergeBatch>;

export const MergeQueueState = z.object({
  /** `owner/name`, lower-cased. */
  repo: z.string().min(3).max(200),
  /** In merge order: the first is the head of the queue. */
  entries: z.array(MergeQueueEntry).max(MERGE_QUEUE_MAX_ENTRIES),
  lease: MergeQueueLease.nullable(),
  /** Held for a red default branch (AI-382); null: not held. Absent in records stored before. */
  mainRed: MainRedHold.nullable().default(null),
  /** The latest re-run round on the default branch (AI-595); null: none. Absent before. */
  mainRerun: MainRerun.nullable().default(null),
  /** The latest failed deploy's fix ticket (AI-726); null or absent: none. */
  deployFix: DeployFix.nullable().optional(),
  /** The latest batch of merges into the default branch (AI-1578); absent: none recorded. */
  mergeBatch: MergeBatch.optional(),
  /** Bumped by every write; 0 for a repo with no stored queue. */
  version: z.number().int().nonnegative(),
});
export type MergeQueueState = z.infer<typeof MergeQueueState>;

/** The empty queue of a repo nothing is stored for. */
export const emptyMergeQueue = (repo: string): MergeQueueState => ({
  repo: repo.toLowerCase(),
  entries: [],
  lease: null,
  mainRed: null,
  mainRerun: null,
  version: 0,
});
