import { z } from "zod";
import { ChangeRecord } from "./change-records";
import { Id, RunStep, Size, Stage, Timestamp } from "./common";
import { QuotaDelta } from "./cost";
import { DispatchDecision, GuardedOutcome } from "./dispatch-caps";
import { ScorerGrade, ScorerId } from "./scorers";
import { STALL_LINES_MAX, StallLine } from "./stall";

/**
 * Dashboards data (AI-102, ADR-0045): delivery and cost per week, per project and overall.
 * Computed on read from stored tickets, ticket events and runs; nothing is stored.
 */

/**
 * Weeks one dashboard covers by default, and at most (ADR-0028: bounds the reads).
 * @public Used by @andy/api, @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const DASHBOARD_DEFAULT_WEEKS = 8;
/** @public Used by @andy/api, @andy/domain through `exports.gen.ts`, which knip doesn't follow. */
export const DASHBOARD_MAX_WEEKS = 26;

/** A figure a read cap left incomplete; `projects` means some projects were left out. */
export const DashboardFigure = z.enum([
  "projects",
  "ticketsByStage",
  "leadTime",
  "reworks",
  "ciGreenFirstTry",
  "reviewBlockers",
  "cost",
  "expensiveRuns",
  /** AI-1060: a day's code host calls couldn't be read, or its agent task minutes are stale. */
  "usage",
  /** AI-1258: the read of the window's ended agent tasks reached its cap, or failed. */
  "scorers",
]);
export type DashboardFigure = z.infer<typeof DashboardFigure>;

/** What finished agent tasks consumed. A task with no usage or no cost is unknown, not $0. */
export const DashboardCost = z.object({
  runs: z.number().int().nonnegative(),
  /** Tasks counted in `runs` whose cost is unknown; they add nothing to the sums below. */
  unknownCostRuns: z.number().int().nonnegative(),
  /** AI-623: the unknown tasks that reported no token usage (they failed or stopped first). */
  noUsageRuns: z.number().int().nonnegative().default(0),
  /** AI-623: the unknown tasks that reported usage on a model with no known price. */
  priceUnknownRuns: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative(),
  /** Prompt tokens: input plus cache read and cache write. */
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  /** AI-676: chat turns that ended on their output cap, so their reply was cut off. */
  cappedTurns: z.number().int().nonnegative().default(0),
  /** Summed percentage points; null when no task had a comparable reading. */
  quotaDelta: QuotaDelta,
});
export type DashboardCost = z.infer<typeof DashboardCost>;

/** A ticket with no size, or a task with no ticket, counts as `unsized`. */
export const DashboardSize = z.enum([...Size.options, "unsized"]);
export type DashboardSize = z.infer<typeof DashboardSize>;

/**
 * Why a weekly outcome number has no value (AI-1067): `no_source` nothing stored records it (no
 * longer given since AI-1198; kept so an answer cached before it still reads),
 * `nothing_merged` nothing merged that week to divide by, `not_read` some of the week's daily
 * records weren't rebuilt yet (a read cap or a failed read), `no_start` tickets were done that
 * week but none has a Ready or In progress move to measure from.
 */
export const OutcomeGap = z.enum(["no_source", "nothing_merged", "not_read", "no_start"]);
export type OutcomeGap = z.infer<typeof OutcomeGap>;

/** One weekly outcome number: a value, or null with the reason. */
export const OutcomeNumber = z.object({
  value: z.number().nonnegative().nullable(),
  gap: OutcomeGap.nullable(),
});
export type OutcomeNumber = z.infer<typeof OutcomeNumber>;

/**
 * The seven numbers that say whether agent work holds up, for one week (AI-1067). Computed on
 * read from the stored daily agent-task records and ticket stage moves.
 */
export const WeekOutcomes = z.object({
  /** Agent PRs merged with no hand commit ÷ agent PRs merged (by their task's end day). */
  cleanMergeShare: OutcomeNumber,
  /** Fix tasks ended this week ÷ PRs linked to a ticket merged this week. */
  fixTasksPerPr: OutcomeNumber,
  /** Tickets sent back from Verifying (a post-deploy check failed) this week. */
  postDeployFailures: OutcomeNumber,
  /**
   * Bug tickets made this week whose source ticket (`Ticket.sourceTicketId`, AI-1198) was Done
   * when the bug was made; 0 when none has a source.
   */
  bugsFromMerged: OutcomeNumber,
  /** Agent PRs reverted, by their task's end day. */
  reverts: OutcomeNumber,
  /** Median hours from Ready to Done (moved on merge), for tickets done this week. */
  readyToMergedHours: OutcomeNumber,
  /** Estimated agent-task cost this week ÷ tickets moved to Done this week, in USD. */
  costPerMerged: OutcomeNumber,
});
export type WeekOutcomes = z.infer<typeof WeekOutcomes>;

export const DashboardWeek = z.object({
  /** Monday 00:00 UTC. */
  start: Timestamp,
  /** The next Monday, or now for the current week. */
  end: Timestamp,
  /** Tickets in each stage at the week's end, archived ones included. */
  ticketsByStage: z.record(Stage, z.number().int().nonnegative()),
  /**
   * Hours from a ticket's first move into Ready (or In progress, if it skipped Ready) to its move
   * into Done, for moves into Done this week; a re-opened ticket's next completion is measured
   * from its first such move after the reopen. Nearest-rank percentiles, null with no samples.
   */
  leadTimeHours: z.object({
    median: z.number().nonnegative().nullable(),
    p90: z.number().nonnegative().nullable(),
    count: z.number().int().nonnegative(),
  }),
  /** Moves from Ready for review back to In progress this week. */
  reworks: z.number().int().nonnegative(),
  /** Tasks ended this week whose PR has a first-try verdict; `rate` is green ÷ known. */
  ciGreenFirstTry: z.object({
    green: z.number().int().nonnegative(),
    known: z.number().int().nonnegative(),
    rate: z.number().min(0).max(1).nullable(),
  }),
  /** Review checks that failed, summed over tasks ended this week. */
  reviewBlockers: z.number().int().nonnegative(),
  cost: DashboardCost,
  /** One entry per step, in `RunStep` order. */
  byStep: z.array(DashboardCost.extend({ step: RunStep })),
  /** One entry per size: S, M, L, unsized. */
  bySize: z.array(DashboardCost.extend({ size: DashboardSize })),
  /** AI-1067: the weekly outcome numbers; null in answers cached before it. */
  outcomes: WeekOutcomes.nullable().default(null),
});
export type DashboardWeek = z.infer<typeof DashboardWeek>;

/** One of the window's most expensive finished agent tasks. */
export const DashboardRun = z.object({
  id: Id,
  projectId: Id,
  ticketId: Id.nullable(),
  ticketKey: z.string().nullable(),
  /** AI-623: a verify task's tickets (it has no `ticketKey`), in the order it verified them. */
  verifyTicketKeys: z.array(z.string()).default([]),
  step: RunStep,
  costUsd: z.number().nonnegative(),
  costIsEstimate: z.boolean(),
  endedAt: Timestamp,
});
export type DashboardRun = z.infer<typeof DashboardRun>;

/** How many of the most expensive tasks a dashboard lists. */
export const DASHBOARD_EXPENSIVE_RUNS = 5;

/**
 * Days the usage figures cover, the last being today (AI-1060).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const DASHBOARD_USAGE_DAYS = 14;

/**
 * One UTC day's use of the shared limits (AI-1060): code host calls counted for the project
 * (the GitHub App's hourly limit) and minutes its agent tasks that ended that day ran (start to
 * end; the Claude subscription).
 */
export const DashboardUsageDay = z.object({
  /** 00:00 UTC. */
  day: Timestamp,
  codeHostCalls: z.number().int().nonnegative(),
  agentMinutes: z.number().nonnegative(),
});
export type DashboardUsageDay = z.infer<typeof DashboardUsageDay>;

/** Weeks the factory trend covers, whatever the dashboard's weeks (AI-942). */
export const FACTORY_TREND_WEEKS = 12;
/**
 * Days of merged improvements the factory trend lists (AI-942).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const FACTORY_IMPROVEMENT_DAYS = 60;
/** Improvements one factory trend lists at most, newest merge first (ADR-0028). */
export const FACTORY_IMPROVEMENTS_MAX = 20;
/**
 * Share a figure must move, late weeks against early weeks, to count as better or worse.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const FACTORY_DIRECTION_CHANGE = 0.1;

/** The figures the factory trend follows (AI-942). */
export const FactoryFigureName = z.enum([
  /** Share of PRs green on CI at the first try; higher is better. */
  "ciGreenFirstTry",
  /** Review checks that failed; lower is better. */
  "reviewBlockers",
  /** Moves from Ready for review back to In progress; lower is better. */
  "reworks",
  /** Agent tasks that failed; lower is better. */
  "failedTasks",
  /** Estimated agent-task cost in USD per ticket moved to Done; lower is better. */
  "costPerDone",
  /** AI-1184: Needs-you raises per ticket moved to Done; lower is better. */
  "needsYouPerTicket",
]);
export type FactoryFigureName = z.infer<typeof FactoryFigureName>;

export const FactoryDirection = z.enum(["better", "flat", "worse"]);
export type FactoryDirection = z.infer<typeof FactoryDirection>;

/**
 * A figure's target (AI-1185) and whether its latest value meets it: the value of the latest week
 * that has one, the week under way included, as the trend shows it.
 */
export const FactoryTarget = z.object({
  /** In the figure's unit: a share from 0 to 1 for CI green on first try. */
  value: z.number().nonnegative(),
  /** The latest value reaches the target (in the better direction); null with no value yet. */
  met: z.boolean().nullable(),
});
export type FactoryTarget = z.infer<typeof FactoryTarget>;

export const FactoryFigure = z.object({
  figure: FactoryFigureName,
  /** Which way is better. */
  better: z.enum(["higher", "lower"]),
  /** One value per week, oldest first; null for a week with nothing to measure. */
  weeks: z.array(z.number().nonnegative().nullable()).max(FACTORY_TREND_WEEKS),
  /** The last six weeks' mean against the first six's; null when either half has no value. */
  direction: FactoryDirection.nullable(),
  /** AI-1185: the figure's target; null for a figure without one (only CI green on first try). */
  target: FactoryTarget.nullable().default(null),
});
export type FactoryFigure = z.infer<typeof FactoryFigure>;

/**
 * Is the factory getting better (AI-942)? The last 12 weeks of a few figures, each with its
 * direction, and the improvements merged in the last 60 days with their verdicts (AI-941).
 * Computed on read like the rest of the dashboard.
 */
export const FactoryTrend = z.object({
  /** Monday 00:00 UTC of the first of the 12 weeks. */
  from: Timestamp,
  to: Timestamp,
  /** Week starts, oldest first; each figure's `weeks` lines up with them. */
  weekStarts: z.array(Timestamp).max(FACTORY_TREND_WEEKS),
  figures: z.array(FactoryFigure),
  /** Failed agent tasks over the 12 weeks by failure cause, most first. */
  failedByCause: z.array(
    z.object({ cause: z.string().max(40), count: z.number().int().positive() }),
  ),
  /**
   * Change records merged in the last 60 days, newest first: each improvement's source, its PR
   * and its verdict (null while its after window is open).
   */
  improvements: z.array(ChangeRecord).max(FACTORY_IMPROVEMENTS_MAX),
});
export type FactoryTrend = z.infer<typeof FactoryTrend>;

/**
 * Ended agent tasks one project's scorer pass rates read at most (AI-1258, ADR-0191); past it
 * the pass rates are partial. The store counts every project's tasks toward it and filters by
 * project after (ADR-0081), so older weeks of a busy window may go unread.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const SCORER_PASS_RATE_RUNS_MAX = 500;
/** Failed grades a dashboard lists at most, newest first (AI-1258). */
export const SCORER_FAILED_GRADES_MAX = 20;

/**
 * One scorer and step's grades in one UTC week; `rate` is passed ÷ graded, null with none.
 * `read` false: the capped task read stopped inside or after this week, so its grades may be
 * missing and a null rate means "not read", not "no grades".
 */
export const ScorerWeekRate = z.object({
  graded: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  rate: z.number().min(0).max(1).nullable(),
  read: z.boolean().default(true),
});
export type ScorerWeekRate = z.infer<typeof ScorerWeekRate>;

/** One scorer's pass rate on one step's agent tasks, per week of the dashboard's `weeks`. */
export const ScorerStepRates = z.object({
  scorer: ScorerId,
  step: RunStep,
  /** Lines up with the dashboard's `weeks`, oldest first. */
  weeks: z.array(ScorerWeekRate).max(DASHBOARD_MAX_WEEKS),
});
export type ScorerStepRates = z.infer<typeof ScorerStepRates>;

/** A grade that didn't reach its pass mark, with the agent task it graded. */
export const ScorerFailedGrade = z.object({
  runId: Id,
  projectId: Id,
  ticketKey: z.string().nullable(),
  step: RunStep,
  scorer: ScorerId,
  label: ScorerGrade.shape.label,
  score: ScorerGrade.shape.score,
  passMark: ScorerGrade.shape.passMark,
  endedAt: Timestamp,
});
export type ScorerFailedGrade = z.infer<typeof ScorerFailedGrade>;

/**
 * Scorer pass rates (AI-1258): computed on read from the grades stored on the window's ended
 * agent tasks. A task counts in the week it ended.
 */
export const ScorerPassRates = z.object({
  /** Each scorer and step with a grade in the window, by scorer then step. */
  rates: z.array(ScorerStepRates),
  /** The window's failed grades, newest first. */
  failed: z.array(ScorerFailedGrade).max(SCORER_FAILED_GRADES_MAX),
  /** Failed grades in the window, listed or not. */
  failedTotal: z.number().int().nonnegative(),
});
export type ScorerPassRates = z.infer<typeof ScorerPassRates>;

const figures = {
  from: Timestamp,
  to: Timestamp,
  /** Oldest first; the last is the current week. */
  weeks: z.array(DashboardWeek),
  /** The window's most expensive tasks, costliest first. */
  expensiveRuns: z.array(DashboardRun).max(DASHBOARD_EXPENSIVE_RUNS),
  /** Figures a read cap truncated; empty when every figure is complete. */
  partial: z.array(DashboardFigure),
  /** AI-1060: the last `DASHBOARD_USAGE_DAYS` UTC days, oldest first, whatever the weeks. */
  usage: z.array(DashboardUsageDay).default([]),
  /** AI-942: the factory trend; null in answers cached before it. */
  factory: FactoryTrend.nullable().default(null),
  /** AI-1258: scorer pass rates; null in answers cached before it, or with no run store. */
  scorers: ScorerPassRates.nullable().default(null),
};

export const ProjectDashboard = z.object({ projectId: Id, key: z.string(), ...figures });
export type ProjectDashboard = z.infer<typeof ProjectDashboard>;

/**
 * Why a project starts no build (AI-1064): a pause first (`paused`, `auto_build_off`,
 * `quota_reserve`), then `nothing_ready`, then the build dispatcher's last stored decision when it
 * was a wait. Null: nothing holds it (its last decision was a start, or there is none).
 */
export const ProjectIdleReason = z.enum([...DispatchDecision.options, "auto_build_off"]);
export type ProjectIdleReason = z.infer<typeof ProjectIdleReason>;

/** One project's activity on the all-projects Insights page (AI-1064); computed on read. */
export const ProjectIdle = z.object({
  projectId: Id,
  key: z.string(),
  /** The newest merge found; null when none was found (see `mergesReadBack`). */
  lastMergeAt: Timestamp.nullable(),
  /**
   * Null when every stored merge was read, so a null `lastMergeAt` means it never merged; else
   * the oldest merge time the capped read reached, so none was found since then.
   */
  mergesReadBack: Timestamp.nullable(),
  readyTickets: z.number().int().nonnegative(),
  reason: ProjectIdleReason.exclude(["started"]).nullable(),
  /** Ready tickets, not paused, and no agent task started and nothing merged for 24 hours. */
  stalled: z.boolean(),
  /**
   * AI-987: open stalls the hourly stall check recorded (open tickets and PRs nothing moves);
   * null when not read (no stall store, or the read failed).
   */
  openStalls: z.number().int().nonnegative().nullable().default(null),
  /** AI-988: the open stalls by name, oldest first, with what was done about each. */
  stalls: z.array(StallLine).max(STALL_LINES_MAX).default([]),
});
export type ProjectIdle = z.infer<typeof ProjectIdle>;

/** All projects: the figures summed across them, then each project's own. */
export const Dashboard = z.object({
  ...figures,
  projects: z.array(ProjectDashboard),
  /** AI-1060: code host calls made for no project (sweeps, App setup); no agent minutes. */
  platformUsage: z.array(DashboardUsageDay).default([]),
  /** AI-1064: each covered project's last merge and why it is idle, by key. */
  idle: z.array(ProjectIdle).default([]),
});
export type Dashboard = z.infer<typeof Dashboard>;

/**
 * Finished UTC weeks the tolerance limits review covers (AI-1250).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const TOLERANCE_REVIEW_WEEKS = 12;
/**
 * Project-weeks with a value a limit needs before the review recommends anything for it.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const TOLERANCE_REVIEW_MIN_WEEKS = 8;

/** What the review recommends for one limit; `limit` is the one in force for `keep`. */
export const ToleranceLimitRecommendation = z.object({
  action: z.enum(["keep", "change"]),
  limit: z.number().nonnegative(),
  why: z.string().max(400),
});
export type ToleranceLimitRecommendation = z.infer<typeof ToleranceLimitRecommendation>;

/** One limit's review: its numbers over the weeks, and a recommendation once there is data. */
export const ToleranceLimitReview = z.object({
  outcome: GuardedOutcome,
  /** The number's name, as Weekly outcomes shows it. */
  label: z.string(),
  /** Which side of the limit is worse. */
  worse: z.enum(["below", "above"]),
  /** A share from 0 to 1, shown as a percent. */
  share: z.boolean(),
  /** The limit in force on every covered project; null when projects differ. */
  current: z.number().nonnegative().nullable(),
  /** Project-weeks with a value; a partial or capped read has none. */
  weeksWithValue: z.number().int().nonnegative(),
  /** Project-weeks whose value crossed the project's limit. */
  crossings: z.number().int().nonnegative(),
  /** The projects with a crossing, by key, with how many weeks crossed. */
  crossedIn: z.array(z.object({ key: z.string(), weeks: z.number().int().positive() })),
  /** Tolerance drops in the weeks that this limit's crossing caused. */
  drops: z.number().int().nonnegative(),
  /** Of those drops, the ones Andy restored afterwards. */
  restores: z.number().int().nonnegative(),
  /** Null: less than `TOLERANCE_REVIEW_MIN_WEEKS` weeks with a value, so nothing is recommended. */
  recommendation: ToleranceLimitRecommendation.nullable(),
});
export type ToleranceLimitReview = z.infer<typeof ToleranceLimitReview>;

/**
 * The tolerance limits review (AI-1250): each guarded limit against the last 12 finished UTC
 * weeks of the projects' weekly outcome numbers (AI-1067) and the drops the guard logged.
 * Computed on read; nothing changes until Andy accepts a recommendation.
 */
export const ToleranceLimitsReview = z.object({
  /** Monday 00:00 UTC of the first week, and of the week after the last. */
  from: Timestamp,
  to: Timestamp,
  minWeeks: z.number().int().positive(),
  /** Keys of the projects covered, at most the dashboard's cap. */
  projects: z.array(z.string()),
  /** True when some projects were left out by the cap. */
  partial: z.boolean(),
  limits: z.array(ToleranceLimitReview),
});
export type ToleranceLimitsReview = z.infer<typeof ToleranceLimitsReview>;

/** Accepting one limit's recommendation: the limit shown, checked against a fresh review. */
export const AcceptToleranceLimit = z.object({
  outcome: GuardedOutcome,
  limit: z.number().nonnegative().max(100),
});
export type AcceptToleranceLimit = z.infer<typeof AcceptToleranceLimit>;
