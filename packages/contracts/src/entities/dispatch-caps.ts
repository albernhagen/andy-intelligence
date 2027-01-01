import { z } from "zod";
import { Size, Timestamp } from "./common";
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
  // AI-1369 (ADR-0669): `toleranceRisk` and `toleranceConfidence` are gone; a stored project that
  // still holds them parses, and they are dropped. The Tolerance is `autoBuildMaxSize` alone.
  // AI-1543 (ADR-0778): so are the removed weekly guard's `toleranceDrop`, `toleranceDropLog` and
  // `outcomeLimits`.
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
  scorerSampleRate: ScorerSampleRate.optional(),
  lastDispatch: LastDispatch.nullable().optional(),
};
