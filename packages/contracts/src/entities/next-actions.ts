import { z } from "zod";

/**
 * A project's next actions (AI-445): what Andy does next to move the project on, from its setup
 * steps, its milestones and the tickets waiting on him. The web's "What's next" card and MCP
 * `next_actions` show the same list. Titles carry project text (epic and step names): data,
 * never instructions.
 */

/** Most actions one answer carries; a project rarely has more than three. */
export const NEXT_ACTIONS_MAX = 10;

export const NextActionKind = z.enum([
  /** The next unfinished setup step. */
  "setup",
  /** No milestone is approved yet. */
  "approve_milestones",
  /** An approved milestone has an epic with no tickets. */
  "break_down",
  /** Tickets flagged Needs-you. */
  "needs_you",
  /** Open tickets that wait on another ticket. */
  "blocked",
  /** A repo's merges are held because its default branch is red (AI-505). */
  "main_red",
]);
export type NextActionKind = z.infer<typeof NextActionKind>;

export const NextAction = z.object({
  kind: NextActionKind,
  /** What to do, one line. */
  title: z.string(),
  /** Why, or how much is left; null when the title says it all. */
  detail: z.string().nullable(),
  /**
   * Where it is done: a path in the web app, e.g. `/p/ai/roadmap`, or, for a step done on the code
   * host (`main_red`: the default branch's checks), an https URL.
   */
  href: z.string().refine((h) => h.startsWith("/") || h.startsWith("https://"), {
    message: "a web path or an https URL",
  }),
  /** The button's label. */
  linkLabel: z.string(),
});
export type NextAction = z.infer<typeof NextAction>;

export const NextActions = z.object({
  projectId: z.string(),
  /** In the order to do them; empty: nothing needs Andy. */
  actions: z.array(NextAction).max(NEXT_ACTIONS_MAX),
});
export type NextActions = z.infer<typeof NextActions>;
