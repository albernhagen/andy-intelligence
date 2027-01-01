import type { ConfigChange } from "../entities";
import type { ConfigChangeLog } from "./config-changes";
import type {
  ConfigChangeScope,
  ProposalLookupCursor,
  ReviewFinding,
  ReviewVerdict,
} from "../entities/config-proposals";

// ── ReviewFindingSource ──────────────────────────────────────────────────────
// The PR review agents' findings, as stored by the control plane (ADR-0097). The writer is
// `ReviewFindingLog`, fed by the review workflow's callback. Finding text is untrusted data.

export interface RecentFindingsQuery {
  /** Findings from the project's `maxPulls` most recently reviewed PRs only. */
  maxPulls: number;
  /** At most this many findings in all (ADR-0028). */
  maxFindings: number;
}

export interface ReviewFindingSource {
  /** The project's findings from its most recently reviewed PRs, newest first. */
  recent(projectId: string, query: RecentFindingsQuery): Promise<ReviewFinding[]>;
  /**
   * One PR's findings: each reviewer's latest verdict on it (AI-957). A read per reviewer, not
   * the project's whole log, for the merge gate and the merge evidence.
   */
  forPull(projectId: string, repo: string, pullNumber: number): Promise<ReviewFinding[]>;
}

/** The writer side (ADR-0097 PR B): the review workflow's callback records each verdict. */
export interface ReviewFindingLog extends ReviewFindingSource {
  /**
   * Stores a reviewer's verdict on a PR, replacing that reviewer's earlier verdict on the same
   * PR (latest head wins), and keeps at most `maxPerProject` verdicts per project. Past the cap
   * the oldest by `recordedAt` are deleted down to `maxPerProject - verdictPruneRoom(max)`, so
   * the whole project is read once per that many writes, not on every write (AI-957).
   */
  recordVerdict(verdict: ReviewVerdict, maxPerProject: number): Promise<void>;
}

// ── ConfigChangeStore ────────────────────────────────────────────────────────
// Audited configuration changes (ARCHITECTURE §5). Proposals are `pending` until Andy decides.
// Nothing here applies a change: no method moves a change to `applied` (M4 config editing).
// Errors are WorkTrackerError (`not_found`, `conflict`), mapped the same way by the API.

/** What `createPending` did: stored it, found an equal pending one, or hit the pending cap. */
export type CreatePendingOutcome =
  | { outcome: "created"; change: ConfigChange }
  | { outcome: "duplicate"; change: ConfigChange }
  | { outcome: "capped"; change: null };

/** The decisions Andy makes on a pending change; neither applies it. */
export type ConfigChangeDecision = "accepted" | "rejected";

/**
 * Read cap (ADR-0191, AI-1079): the most changes `latestDecision` reads for one `dedupeKey`.
 * A read that reaches it may miss the latest decision; the adapter logs a warning.
 */
export const CONFIG_CHANGE_DECISION_READ_MAX = 500;

/** Pending proposals (here) and the applied log (`ConfigChangeLog`, M4.11) in one collection. */
export interface ConfigChangeStore extends ConfigChangeLog {
  /**
   * Stores a `pending` change, atomically: when a pending change with the same `dedupeKey`
   * exists it comes back instead (`duplicate`); when its project (`projectId`, null included)
   * already has `maxPending` pending changes nothing is written (`capped`). Concurrent calls
   * can't pass either check together.
   */
  createPending(change: ConfigChange, maxPending: number): Promise<CreatePendingOutcome>;
  get(id: string): Promise<ConfigChange | null>;
  /**
   * Every pending change (of one project when given), newest first. Complete: `createPending`
   * caps pending changes per project, so this list is bounded without a read cap of its own.
   */
  listPending(projectId?: string): Promise<ConfigChange[]>;
  /**
   * The most recently decided change (accepted or rejected, by `decidedAt`) with this
   * `dedupeKey`, or null. Proposals use it so a decided kind comes back only on new evidence.
   */
  latestDecision(dedupeKey: string): Promise<ConfigChange | null>;
  /**
   * The accepted changes whose rules PR is `url` (AI-941: the PR merged), at most `limit`. One
   * equality read; an Accept all covers at most CONFIG_DECISION_MAX_IDS changes.
   */
  listAcceptedForPullRequest(url: string, limit: number): Promise<ConfigChange[]>;
  /** The project's lookup cursor (AI-137), or null before its first capped sweep. */
  getLookupCursor(projectId: string): Promise<ProposalLookupCursor | null>;
  /** Replaces the project's lookup cursor; last write wins (a lost race repeats one page). */
  setLookupCursor(cursor: ProposalLookupCursor): Promise<void>;
  /**
   * Pending → accepted or rejected, recording who and when, and for an accept the PR that adds
   * its text (AI-540); `appliedAt` stays null. `conflict` when the change isn't pending,
   * `not_found` when unknown.
   */
  decide(
    id: string,
    decision: ConfigChangeDecision,
    by: string,
    at: string,
    pullRequest?: ConfigChange["pullRequest"],
  ): Promise<ConfigChange>;
  /**
   * A decided change back to pending (AI-717: Undo of an Autopilot decision): status pending,
   * `decidedBy`, `decidedAt` and `pullRequest` cleared; nothing else changes. Atomic. `conflict`
   * unless it is accepted or rejected by `decidedBy`, `not_found` when unknown.
   */
  reopen(id: string, decidedBy: string): Promise<ConfigChange>;
  /**
   * Appends `text` to a pending change's reason, after a blank line, keeping at most
   * `CONFIG_CHANGE_REASON_APPEND_MAX` characters of reason; nothing else changes. Atomic.
   * `conflict` when the change isn't pending (decided meanwhile), `not_found` when unknown.
   */
  appendReason(id: string, text: string): Promise<ConfigChange>;
  /**
   * A pending change's `prOpening` (AI-897), set only while its current claim's `at` is
   * `expectedAt` (null: no claim): two accepts can't both claim it. Nothing else changes. Atomic.
   * `conflict` when the change isn't pending or the claim moved, `not_found` when unknown.
   */
  setPrOpening(
    id: string,
    prOpening: ConfigChange["prOpening"],
    expectedAt: string | null,
  ): Promise<ConfigChange>;
  /**
   * A pending change's scope and its reason (AI-567); nothing else changes. Atomic. `conflict`
   * when the change isn't pending, `not_found` when unknown.
   */
  setScope(id: string, scope: ConfigChangeScope, reason: string | null): Promise<ConfigChange>;
  /**
   * Pending → routed (AI-567), recording who and when, scope `platform`: the claim, taken before
   * its ticket is filed so two callers can't both file one (`platformTicket` null until
   * `attachTicket`). Atomic. `conflict` when the change isn't pending, `not_found` when unknown.
   */
  route(id: string, by: string, at: string): Promise<ConfigChange>;
  /**
   * Sets a routed change's platform-feedback `ticket`. Atomic. `conflict` unless routed with no
   * ticket yet, `not_found` when unknown.
   */
  attachTicket(
    id: string,
    ticket: NonNullable<ConfigChange["platformTicket"]>,
  ): Promise<ConfigChange>;
  /**
   * Routed → pending with `scope` and `reason` (default `project`: Andy kept it in its project;
   * `platform`: its filing failed, AI-567). The decision is cleared, `platformTicket` kept for
   * reference. Atomic. `conflict` unless routed.
   */
  unroute(id: string, reason: string, scope?: ConfigChangeScope): Promise<ConfigChange>;
  /**
   * Routed changes (of one project when given), newest decided first, at most `limit` (capped
   * at PLATFORM_FEEDBACK_LIMITS.listRouted).
   */
  listRouted(projectId: string | undefined, limit: number): Promise<ConfigChange[]>;
  /**
   * Takes one of the project's automatic platform-feedback slots for UTC `day` (`YYYY-MM-DD`,
   * AI-1213): true when fewer than `max` were taken that day, counting this one; false, and
   * nothing written, otherwise. Atomic: concurrent calls never take more than `max` in a day.
   */
  takePlatformFeedbackSlot(projectId: string, day: string, max: number): Promise<boolean>;
  /**
   * Gives back one slot taken for UTC `day` when an Improve platform ticket's create failed
   * (AI-1213), so a fix retried every pass can't spend the day's slots without filing anything. Atomic; a no-op when
   * the stored day is another one or its count is already 0.
   */
  releasePlatformFeedbackSlot(projectId: string, day: string): Promise<void>;
  /**
   * Records a repeated problem for the project's next Improve run (AI-1118, ADR-0514),
   * atomically; `change.status` must be `for_improve`. When one with the same `dedupeKey` is
   * already waiting, that one is updated in place (`diff`, `reason`, `scope*`, `decidedAt`) and
   * comes back (`duplicate`), so a problem waits once. A pending proposal with the same
   * `dedupeKey` (from before AI-1118) comes back unchanged (`duplicate`), and nothing is written,
   * so Andy's Inbox card and Improve never get the same problem. When the project already has `maxWaiting`
   * waiting, nothing is written (`capped`).
   */
  recordForImprove(change: ConfigChange, maxWaiting: number): Promise<CreatePendingOutcome>;
  /** The project's problems waiting for Improve, newest first; bounded by `recordForImprove`'s cap. */
  listForImprove(projectId: string): Promise<ConfigChange[]>;
  /**
   * Hands every waiting problem of the project to one Improve run, atomically: each moves to
   * `given_to_improve` with `decidedBy: by` and `decidedAt: at` and comes back, newest first.
   * Two runs can't take the same problem; none waiting: empty.
   */
  takeForImprove(projectId: string, by: string, at: string): Promise<ConfigChange[]>;
  /**
   * The project's `agent_file_note` changes (AI-1575), oldest first; stored with `append`, whose
   * writer caps how many wait.
   */
  listAgentFileNotes(projectId: string): Promise<ConfigChange[]>;
  /**
   * Marks those of `ids` that are the project's waiting notes as dealt with, atomically: each
   * moves to `given_to_improve` with `decidedBy: by` and `decidedAt: at` and comes back. An id
   * that is no waiting note of the project is ignored.
   */
  settleAgentFileNotes(
    projectId: string,
    ids: readonly string[],
    by: string,
    at: string,
  ): Promise<ConfigChange[]>;
}

/** A waiting problem updated with a newer recording of it (shared by every adapter). */
export function rerecorded(waiting: ConfigChange, fresh: ConfigChange): ConfigChange {
  return {
    ...waiting,
    diff: fresh.diff,
    reason: fresh.reason,
    scope: fresh.scope,
    scopeReason: fresh.scopeReason,
    scopeLocked: fresh.scopeLocked,
    decidedAt: fresh.decidedAt,
  };
}

/** Longest reason `appendReason` leaves on a change. */
export const CONFIG_CHANGE_REASON_APPEND_MAX = 4000;

/** The reason after appending `text` (shared by every adapter). */
export function appendedReason(reason: string, text: string): string {
  return `${reason}\n\n${text}`.slice(0, CONFIG_CHANGE_REASON_APPEND_MAX);
}

/** A decided change back to pending, as `reopen` writes it (shared by every adapter). */
export function reopened<T extends { status: string }>(change: T): T {
  return { ...change, status: "pending", decidedBy: null, decidedAt: null, pullRequest: null };
}
