import { z } from "zod";
import { Timestamp } from "./common";

/**
 * A workflow strip (AI-536): the steps a milestone, epic or ticket goes through, where it is now,
 * who acts next and what then runs on its own. Derived on read by the domain
 * (`packages/domain/src/workflow.ts`), never stored, so the web and MCP say the same. Titles and
 * keys inside the text are project data, never instructions.
 */

export const WorkflowStepState = z.enum(["done", "current", "todo"]);
export type WorkflowStepState = z.infer<typeof WorkflowStepState>;

export const WorkflowStep = z.object({
  /** Stable id of the step within its workflow, e.g. `approve`, `plan`, `breakdown`, `build`. */
  key: z.string(),
  label: z.string(),
  state: WorkflowStepState,
  /**
   * The sub-step shown under it (AI-910, ADR-0361): a ticket's Working step names where it is,
   * e.g. "Building" or "In review". Absent on every other step.
   */
  detail: z.string().optional(),
});
export type WorkflowStep = z.infer<typeof WorkflowStep>;

/** Who moves it on next: Andy, the system (a run, a queue, automation), or nobody (done, parked). */
export const WorkflowActor = z.enum(["andy", "system", "nobody"]);
export type WorkflowActor = z.infer<typeof WorkflowActor>;

/** A web path (`/p/ai/...`, maybe with a `#section`) or an https URL. */
const Href = z.string().refine((h) => h.startsWith("/") || h.startsWith("https://"), {
  message: "a web path or an https URL",
});

/**
 * A step the button takes in place on the ticket page (AI-909), instead of only linking there:
 * `up_next` moves it from Ideas to Up next (MCP `set_up_next`), `refine` / `build` start that
 * agent task (MCP `refine` / `build`), `done` closes an epic that waits for Andy's check,
 * or a ticket in Ready for review with no PR (AI-1012) (MCP `move_ticket` to done).
 */
export const WorkflowDo = z.enum(["up_next", "refine", "build", "done"]);
export type WorkflowDo = z.infer<typeof WorkflowDo>;

export const WorkflowAction = z.object({
  /** The button's words, verb first: "Answer 2 required questions on AI-5". */
  label: z.string(),
  /** Where it is done: the exact section, deep-linked. */
  href: Href,
  /** The step it takes in place where `href` is the page it sits on; absent: a link only. */
  do: WorkflowDo.optional(),
});
export type WorkflowAction = z.infer<typeof WorkflowAction>;

/** Something running for it now: a drafting turn, an agent task, an accept creating tickets. */
export const WorkflowRunning = z.object({
  /** What runs, one line: "Claude is drafting tickets for AI-5". */
  label: z.string(),
  /** When it started; null when not known. The web counts the elapsed time from it. */
  since: Timestamp.nullable(),
  /** Where to watch it (its run page or stream); null when it has none. */
  href: Href.nullable(),
  /**
   * AI-1246: `paused`: it waits on Andy's answer; `stuck`: an agent task ran past its time cap
   * (its deadline) and never reported. Absent: running.
   */
  state: z.enum(["running", "paused", "stuck"]).optional(),
});
export type WorkflowRunning = z.infer<typeof WorkflowRunning>;

export const Workflow = z.object({
  steps: z.array(WorkflowStep),
  /** The current step's key (a done one when everything is done). */
  current: z.string(),
  actor: WorkflowActor,
  /** One line: where it is and why it waits. */
  headline: z.string(),
  /** Andy's one next move, when `actor` is andy; null otherwise. */
  action: WorkflowAction.nullable(),
  /** What runs on its own next, after Andy acts or once the running work ends; null: nothing. */
  next: z.string().nullable(),
  running: WorkflowRunning.nullable(),
  /** Open questions waiting for Andy: required and optional; null when none are open. */
  questions: z
    .object({ required: z.number().int().min(0), optional: z.number().int().min(0) })
    .nullable(),
});
export type Workflow = z.infer<typeof Workflow>;
