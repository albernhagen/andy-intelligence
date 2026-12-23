import { z } from "zod";
import { Id, RunStep, Timestamp } from "./common";
import { DashboardCost, DashboardRun, DashboardSize, DASHBOARD_EXPENSIVE_RUNS } from "./dashboard";

/**
 * One project's agent-task figures for one UTC day (AI-624, ADR-0227): what the dashboards sum
 * into weeks instead of reading every ended task. Derived data: rebuilt from the day's ended
 * tasks, never added to, so it can be deleted and rebuilt. A task ending marks its day dirty;
 * the next dashboard read rebuilds it.
 */

/** A costliest task as stored: ticket ids, not keys; keys are looked up when read. */
export const StoredDashboardRun = DashboardRun.omit({
  ticketKey: true,
  verifyTicketKeys: true,
}).extend({ verifyTicketIds: z.array(Id).default([]) });
export type StoredDashboardRun = z.infer<typeof StoredDashboardRun>;

/** AI-1067: one day's PR outcomes, summed into the weekly outcome numbers. */
export const RunDayOutcomes = z.object({
  /** PRs linked to a ticket that merged this day, whoever opened them. */
  mergedPrs: z.number().int().nonnegative(),
  /**
   * Agent tasks ended this day whose PR merged and whose hand commits were counted (Andy's
   * commits on the PR, recorded when it closed).
   */
  agentPrsMerged: z.number().int().nonnegative(),
  /** Of `agentPrsMerged`, those with no hand commit. */
  agentPrsNoHandCommit: z.number().int().nonnegative(),
  /** Agent tasks ended this day whose merged PR was later reverted. */
  reverts: z.number().int().nonnegative(),
});
export type RunDayOutcomes = z.infer<typeof RunDayOutcomes>;

export const StoredRunDay = z.object({
  projectId: Id,
  /** 00:00 UTC. */
  day: Timestamp,
  /**
   * When the day's ended tasks were read for this record. A write read earlier than the stored
   * one is dropped: it may miss a task that ended, or a metric that changed, since.
   */
  readAt: Timestamp,
  /**
   * When a task of this day last ended or changed after `readAt`, or null: the record is stale
   * until rebuilt.
   */
  dirtyAt: Timestamp.nullable().default(null),
  /** False when the day had more ended tasks than one read takes (`MAX_DAY_RUNS`). */
  complete: z.boolean(),
  /** Tasks ended this day whose PR has a first-try verdict. */
  ciGreenFirstTry: z.object({
    green: z.number().int().nonnegative(),
    known: z.number().int().nonnegative(),
  }),
  reviewBlockers: z.number().int().nonnegative(),
  cost: DashboardCost,
  /** One entry per step, in `RunStep` order. */
  byStep: z.array(DashboardCost.extend({ step: RunStep })),
  /** One entry per size, by the ticket's size when the record was written. */
  bySize: z.array(DashboardCost.extend({ size: DashboardSize })),
  /**
   * AI-1060: minutes the day's ended tasks ran, start to end (a task with no start adds none).
   * Null in records written before it: the day is rebuilt on its next read.
   */
  agentMinutes: z.number().nonnegative().nullable().default(null),
  /**
   * AI-942: the day's failed tasks by their failure cause (`unknown` when none was recorded).
   * Null in records written before it: the day is rebuilt on its next read.
   */
  failedByCause: z
    .record(z.string().regex(/^[a-z_]{1,40}$/), z.number().int().nonnegative())
    .nullable()
    .default(null),
  /**
   * AI-1067: what happened to the PRs behind the weekly outcome numbers. Null in records written
   * before it: the day is rebuilt on its next read.
   */
  outcomes: RunDayOutcomes.nullable().default(null),
  /** The day's costliest tasks with a known cost, costliest first. */
  expensiveRuns: z.array(StoredDashboardRun).max(DASHBOARD_EXPENSIVE_RUNS),
});
export type StoredRunDay = z.infer<typeof StoredRunDay>;

/**
 * True when a task changed after the record's tasks were read: it must be rebuilt. Used by
 * @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 * @public
 */
export const isDirtyRunDay = (r: Pick<StoredRunDay, "readAt" | "dirtyAt">) =>
  r.dirtyAt !== null && Date.parse(r.dirtyAt) >= Date.parse(r.readAt);

/** True when `next` was read before `stored`, so it may be missing what `stored` saw. */
export const isStaleRunDay = (
  stored: Pick<StoredRunDay, "readAt">,
  next: Pick<StoredRunDay, "readAt">,
) => Date.parse(next.readAt) < Date.parse(stored.readAt);
