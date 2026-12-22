import { z } from "zod";
import { Id, RunStep, Size, Stage, Timestamp } from "./common";
import { QuotaDelta } from "./cost";
import { DispatchDecision } from "./dispatch-caps";
import { STALL_DONE_MAX, StallDone } from "./stall";

/**
 * Dashboards data (AI-102, ADR-0045): delivery and cost per week, per project and overall.
 * Computed on read from stored tickets, ticket events and runs; nothing is stored.
 */

/** Weeks one dashboard covers by default, and at most (ADR-0028: bounds the reads). */
export const DASHBOARD_DEFAULT_WEEKS = 8;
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

/** Days the usage figures cover, the last being today (AI-1060). */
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
  /** AI-988: each open stall and what was done about it, at most `STALL_DONE_MAX`. */
  stallsDone: z.array(StallDone).max(STALL_DONE_MAX).default([]),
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
