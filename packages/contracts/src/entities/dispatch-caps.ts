import { z } from "zod";
import { Id, Size, Timestamp } from "./common";
import { Confidence, Risk } from "./scores";
import { SCORER_SAMPLE_RATE_DEFAULT, ScorerSampleRate } from "./scorers";

/** Project dispatch settings and the dispatcher's last decision (ADR-0079). */

/** Runs at once per project when Andy hasn't set the dial (ADR-0079). */
export const RUNS_AT_ONCE_DEFAULT = 2;
/**
 * The highest the dial goes (ADR-0079, AI-722): the global cap across projects, which automatic
 * starts reach only while a fresh quota reading shows room.
 */
export const RUNS_AT_ONCE_MAX = 8;
/**
 * Agent tasks across all projects while quota is unknown, with no fresh reading (AI-722).
 * @public Used by @andy/domain, @andy/web through `exports.gen.ts`, which knip doesn't follow.
 */
export const RUNS_AT_ONCE_UNKNOWN_QUOTA_MAX = 4;

/** Epic runs at once per project when Andy hasn't set the limit (AI-846). */
export const EPIC_RUNS_AT_ONCE_DEFAULT = 3;

const RunsAtOnce = z.number().int().min(1).max(RUNS_AT_ONCE_MAX);

/**
 * Which project gets a freed agent task slot first when slots across projects are short (AI-1061,
 * ADR-0603): high before normal before low, longest wait first inside one priority.
 */
export const ProjectPriority = z.enum(["high", "normal", "low"]);
export type ProjectPriority = z.infer<typeof ProjectPriority>;

/** Why the dispatcher won't start a run now (ADR-0079). */
export const DispatchIdleReason = z.enum([
  "paused",
  "project_cap",
  "global_cap",
  "prs_waiting_cap",
  "quota_reserve",
  // Quota at warn: one agent task in flight across all projects (AI-92).
  "quota_warn",
  // A pay_per_use agent task would pass a spend cap, or its cost is unknown (AI-248).
  "spend_cap",
]);
export type DispatchIdleReason = z.infer<typeof DispatchIdleReason>;

/** The dispatcher's last decision for a project: an idle reason, or what it found under the caps. */
export const DispatchDecision = z.enum([
  ...DispatchIdleReason.options,
  "started",
  "nothing_ready",
  // Ready tickets wait only because their touches overlap a run in flight (ADR-0080).
  "touches_overlap",
  // Ready tickets wait only because their milestone isn't approved (ADR-0131, AI-306).
  "milestone_held",
  // Ready tickets wait only because they are above the project's auto-build size or unsized (AI-725).
  "size_held",
  // Ready tickets wait only because their epic has its runs at once in flight (AI-848).
  "epic_cap",
]);
export type DispatchDecision = z.infer<typeof DispatchDecision>;

export const LastDispatch = z.object({
  decision: DispatchDecision,
  /** When the dispatcher first reached this decision. */
  at: Timestamp,
});
export type LastDispatch = z.infer<typeof LastDispatch>;

/** A Tolerance's three parts, as stored on a project (AI-1015). */
export const ToleranceLevel = z.object({
  size: Size.nullable(),
  risk: Risk,
  confidence: Confidence,
});
export type ToleranceLevel = z.infer<typeof ToleranceLevel>;

/**
 * The weekly outcome guard's last drop (AI-1069): written only by the domain. `week` (the outcome
 * week's Monday) makes the check run at most once per project and week. `previous` is the
 * Tolerance before the open row's first drop, which its Restore button sets back; null once
 * restored or when no row is open. `lowered` is the Tolerance the drops left: Restore sets
 * `previous` back only while the project still has it, so it never overwrites a later hand
 * change. `ticketId` is the open row's ticket.
 */
export const ToleranceDrop = z.object({
  week: Timestamp,
  at: Timestamp,
  previous: ToleranceLevel.nullable(),
  lowered: ToleranceLevel.nullable(),
  ticketId: Id.nullable(),
});
export type ToleranceDrop = z.infer<typeof ToleranceDrop>;

/**
 * The weekly outcome numbers the guard has a limit for (AI-1069): the ones that say agent work
 * didn't hold up.
 */
export const GuardedOutcome = z.enum([
  "cleanMergeShare",
  "fixTasksPerPr",
  "postDeployFailures",
  "reverts",
]);
export type GuardedOutcome = z.infer<typeof GuardedOutcome>;

/**
 * A project's changed outcome limits (AI-1250): written only by an accepted limits review
 * recommendation. A number left out keeps the code's starting limit (ADR-0567).
 */
export const OutcomeLimits = z
  .object({
    cleanMergeShare: z.number().min(0).max(1),
    fixTasksPerPr: z.number().nonnegative().max(100),
    postDeployFailures: z.number().nonnegative().max(100),
    reverts: z.number().nonnegative().max(100),
  })
  .partial();
export type OutcomeLimits = z.infer<typeof OutcomeLimits>;

/** Drops one project's log keeps, newest last (ADR-0028); 26 covers half a year of weeks. */
export const TOLERANCE_DROP_LOG_MAX = 26;

/**
 * One Tolerance drop the weekly guard made (AI-1250), for the limits review: its outcome week,
 * the numbers whose limit it crossed, and whether Andy's Restore set it back afterwards. Only
 * drops that lowered the Tolerance are logged; a project already at its lowest has none.
 */
export const ToleranceDropRecord = z.object({
  week: Timestamp,
  outcomes: z.array(GuardedOutcome).max(GuardedOutcome.options.length),
  restored: z.boolean(),
  /** The drop opened a new Needs-you row; a Restore marks this one and the later ones restored. */
  first: z.boolean(),
});
export type ToleranceDropRecord = z.infer<typeof ToleranceDropRecord>;

/** Spread into `Project`; the defaults cover documents older than the fields. */
export const projectDispatchFields = {
  /** Runs in flight the project may have, of any step (Andy's dial, ADR-0079). */
  runsAtOnce: RunsAtOnce.default(RUNS_AT_ONCE_DEFAULT),
  /**
   * Parallel builds (AI-846): off by default. The switch for building several tickets of one epic
   * at once; nothing reads it yet.
   */
  parallelBuilds: z.boolean().default(false),
  /**
   * Runs at once per epic (AI-846): 1 up to the project's dial (`runsAtOnce`), checked when
   * Andy sets it. The build dispatcher starts no more builds of one epic than the lower of the
   * two (AI-848).
   */
  epicRunsAtOnce: RunsAtOnce.default(EPIC_RUNS_AT_ONCE_DEFAULT),
  /** AI-1061 (ADR-0603): its place when slots across projects are short; stored before it: normal. */
  dispatchPriority: ProjectPriority.default("normal"),
  /** The dispatchers start nothing in this project; runs in flight finish (ADR-0079). */
  paused: z.boolean().default(false),
  /**
   * Milestones in order (AI-482, ADR-0194): refine and build dispatch start only tickets of the
   * first approved milestone that isn't done, in roadmap order, or of none. Default off.
   */
  milestonesInOrder: z.boolean().default(false),
  /**
   * The largest ticket size auto-build starts (AI-725, ADR-0249); a larger or unsized Ready ticket
   * waits for Andy's start. Null (default): any size. Andy's own start is never held by it.
   */
  autoBuildMaxSize: Size.nullable().default(null),
  /**
   * The Tolerance's risk part (AI-1015, ADR-0428): the highest risk at which Autopilot accepts a
   * recommended answer on its own. Its size part is `autoBuildMaxSize`, which also limits what
   * auto-build starts; its confidence part is `toleranceConfidence`.
   */
  toleranceRisk: Risk.default("low"),
  /** The Tolerance's confidence part (AI-1015): the lowest confidence Autopilot answers at. */
  toleranceConfidence: Confidence.default("medium"),
  /** AI-1069: the weekly outcome guard's last drop; null until its first. Never a setting. */
  toleranceDrop: ToleranceDrop.nullable().default(null),
  /** AI-1250: the guard's drops, oldest first, for the limits review. Never a setting. */
  toleranceDropLog: z.array(ToleranceDropRecord).max(TOLERANCE_DROP_LOG_MAX).default([]),
  /** AI-1250: outcome limits changed from the code's starting ones by an accepted review. */
  outcomeLimits: OutcomeLimits.default({}),
  /**
   * AI-1256 (ADR-0606): percent of the project's agent tasks sampled for scorer grades. The
   * default covers projects with no setting, so managed projects get scorers with no setup.
   */
  scorerSampleRate: ScorerSampleRate.default(SCORER_SAMPLE_RATE_DEFAULT),
  /** Written only by the build dispatcher; null until its first decision. */
  lastDispatch: LastDispatch.nullable().default(null),
};

/**
 * Spread into `ProjectPatch`: no defaults, so a patch of one switch can't reset the others.
 * @public Used by other contracts modules through `exports.gen.ts`, which knip doesn't follow.
 */
export const projectDispatchPatch = {
  runsAtOnce: RunsAtOnce.optional(),
  parallelBuilds: z.boolean().optional(),
  // No bounds here: the project service checks 1 up to the dial and names the limit (AI-846).
  epicRunsAtOnce: z.number().int().optional(),
  dispatchPriority: ProjectPriority.optional(),
  paused: z.boolean().optional(),
  milestonesInOrder: z.boolean().optional(),
  autoBuildMaxSize: Size.nullable().optional(),
  toleranceRisk: Risk.optional(),
  toleranceConfidence: Confidence.optional(),
  toleranceDrop: ToleranceDrop.nullable().optional(),
  toleranceDropLog: z.array(ToleranceDropRecord).max(TOLERANCE_DROP_LOG_MAX).optional(),
  outcomeLimits: OutcomeLimits.optional(),
  scorerSampleRate: ScorerSampleRate.optional(),
  lastDispatch: LastDispatch.nullable().optional(),
};
