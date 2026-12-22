import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Auto-plan (AI-546, ADR-0209): with a project's `autoPlan` on, planning chains itself. Each
 * epic with no tickets and no breakdown in a current approved milestone gets its breakdown drafted
 * (milestones with no epics got a milestone interview turn until AI-959 removed it). Drafts wait
 * in Needs-you for Andy's answers and approval; nothing is created before he approves.
 */

/** Automatic draft starts per project per rolling 24 hours, and per sweep (ADR-0191). */
export const AUTO_PLAN_LIMITS = {
  perDay: 8,
  perSweep: 3,
  windowMs: 24 * 60 * 60_000,
} as const;

/** What one automatic start drafted: `breakdown:<epicId>` (`interview:<milestoneId>` before AI-959). */
export const AutoPlanTarget = z.string().regex(/^(interview|breakdown):[A-Za-z0-9_-]{1,64}$/);
export type AutoPlanTarget = z.infer<typeof AutoPlanTarget>;

/** The stored record of automatic starts: the cap and the dedupe read it. */
export const AutoPlanState = z.object({
  /** Starts within the last `windowMs`, oldest first; older ones are dropped on each write. */
  starts: z
    .array(z.object({ target: AutoPlanTarget, at: Timestamp }))
    .max(AUTO_PLAN_LIMITS.perDay * 4),
  /** Set when the cap held a draft back: when, and how many waited. Cleared once none wait. */
  held: z.object({ at: Timestamp, waiting: z.number().int().min(1) }).nullable(),
});
export type AutoPlanState = z.infer<typeof AutoPlanState>;

/**
 * Spread into `Project`. Stored projects without the field read as off (no surprise automatic
 * spend); `buildProject` turns it on for new projects.
 */
export const projectAutoPlanFields = {
  autoPlan: z.boolean().default(false),
  autoPlanState: AutoPlanState.nullable().default(null),
};

/** Spread into `ProjectPatch`: no defaults, so a patch of another switch can't reset these. */
export const projectAutoPlanPatch = {
  autoPlan: z.boolean().optional(),
  autoPlanState: AutoPlanState.nullable().optional(),
};

/** One sweep's outcome, for the route and MCP `run_auto_plan`. */
export const AutoPlanSweepResult = z.object({
  /** Off, paused, or another sweep of this project was running: nothing was looked at. */
  skipped: z.enum(["off", "paused", "busy"]).nullable(),
  started: z.array(z.object({ target: AutoPlanTarget, label: z.string() })),
  /** Starts that were tried and refused (a dial, chat off), with the reason. */
  failed: z.array(z.object({ target: AutoPlanTarget, label: z.string(), reason: z.string() })),
  /** Drafts the daily cap held back this sweep. */
  held: z.number().int().min(0),
  /**
   * AI-817: epics not drafted because open epics in their milestone already cover every
   * Done-when line (`by`: those epics' keys).
   */
  covered: z
    .array(z.object({ target: AutoPlanTarget, label: z.string(), by: z.array(z.string()) }))
    .default([]),
});
export type AutoPlanSweepResult = z.infer<typeof AutoPlanSweepResult>;
