import { z } from "zod";
import { AutopilotAskReason, AutopilotSubject } from "./autopilot";
import { Id } from "./common";

/**
 * Do all on a routine Needs-you group (AI-925, ADR-0317): the inbox summary's routine clusters
 * whose rows one action settles the same way each time. Each row runs the rule Autopilot uses
 * for it, so Do all never takes an action Autopilot couldn't. Blockers that stop all work and
 * failed tasks have no Do all. `merge` (AI-979) is the To merge group's Merge all: green PRs only
 * Andy merges, merged in queue order from the web app; over MCP it previews and merges nothing.
 * `questions` (AI-1053, ADR-0488): open questions whose recommendation is one of their options,
 * each answered with it as Andy's own answer, logged with Undo.
 */
export const DoAllCluster = z.enum([
  "not_ready",
  "could_not_start",
  "to_done",
  "config_proposals",
  "merge",
  "questions",
]);
export type DoAllCluster = z.infer<typeof DoAllCluster>;

/**
 * Take recommended actions on one inbox section (AI-1222, ADR-0572): every Do all group listed
 * under that section's heading in one preview and one run. Sections with no group (blocking all
 * work, security, platform problems) have none.
 */
export const DoAllSection = z.enum(["merge", "decide", "act", "failed"]);
export type DoAllSection = z.infer<typeof DoAllSection>;

/** Rows one Do all acts on at most (ADR-0191); the rest wait for the next click. */
export const DO_ALL_MAX = 20;

/** One row a Do all covers, and what it would do there. */
export const DoAllRow = z.object({
  projectId: Id,
  /** The item: a ticket (title starts with its key) or a config proposal. */
  subject: AutopilotSubject,
  /** True: the action runs on it; false: it stays in Needs-you, `why` says why. */
  act: z.boolean(),
  why: AutopilotAskReason.nullable(),
  /** One line: what will happen, or why it is left. */
  text: z.string().max(600),
  /**
   * Merge all: the PR's head commit the row was shown at; the run merges only that head.
   * Questions (AI-1053): a fingerprint of the question, its options and recommendation; the run
   * skips a question that changed since.
   */
  pin: z.string().max(64).nullable().optional(),
  /** A section's row (AI-1222): the group whose action runs it; absent on a left row. */
  cluster: DoAllCluster.optional(),
  /** A section's or the whole inbox's row (AI-1223): the inbox section it is listed under. */
  section: DoAllSection.optional(),
});
export type DoAllRow = z.infer<typeof DoAllRow>;

/** What a Do all would do: the rows, at most `DO_ALL_MAX`, before anything runs. */
export const DoAllPreview = z.object({
  /** Null on a section's preview (AI-1222): each row names its own group. */
  cluster: DoAllCluster.nullable(),
  section: DoAllSection.optional(),
  /** AI-1223: the whole inbox's preview, every section at once; rows say their `section`. */
  inbox: z.literal(true).optional(),
  /** The button's words, e.g. "Refine again". */
  label: z.string().max(60),
  rows: z.array(DoAllRow).max(DO_ALL_MAX),
  /** Rows of the group past the cap, left for the next click. */
  more: z.number().int().nonnegative(),
});
export type DoAllPreview = z.infer<typeof DoAllPreview>;

/** One row's result. `actionId`: its entry in the project's Autopilot log, for Undo. */
export const DoAllResult = z.object({
  projectId: Id,
  subject: AutopilotSubject,
  outcome: z.enum(["done", "skipped", "failed"]),
  text: z.string().max(600),
  actionId: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .nullable(),
});
export type DoAllResult = z.infer<typeof DoAllResult>;

export const DoAllRun = z.object({
  cluster: DoAllCluster.nullable(),
  section: DoAllSection.optional(),
  inbox: z.literal(true).optional(),
  results: z.array(DoAllResult).max(DO_ALL_MAX),
});
export type DoAllRun = z.infer<typeof DoAllRun>;

/**
 * The request: the group, the section or the whole inbox (exactly one), its scope (a project, or every
 * project), and for a run the rows the preview showed (subject ids), so only what Andy saw runs.
 */
export const DoAllRequest = z.object({
  cluster: DoAllCluster.optional(),
  /** AI-1222: every group in this inbox section; set instead of `cluster`. */
  section: DoAllSection.optional(),
  /** AI-1223: every section of the inbox at once; set instead of `cluster` or `section`. */
  inbox: z.literal(true).optional(),
  projectId: Id.nullable().default(null),
  ids: z.array(Id).min(1).max(DO_ALL_MAX).optional(),
  /** Each id's `pin` from the preview (Merge all, questions). A row that changed since is skipped. */
  pins: z.record(Id, z.string().max(64)).optional(),
  /** A section's or the inbox's run: each id's `cluster` from the preview. An id without one is skipped. */
  clusters: z.record(Id, DoAllCluster).optional(),
});
export type DoAllRequest = z.infer<typeof DoAllRequest>;
