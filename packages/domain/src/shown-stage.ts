import type { Stage, Ticket } from "@andy/contracts";

/**
 * The four stages Andy sees (AI-910, ADR-0361): Ideas, Up next, Working, Done. Stored stages
 * (`Stage`) stay as they are; this is how they show. Andy's one move is Ideas to Up next; refine,
 * Ready, build, review and the post-deploy check are steps inside Working, shown as progress.
 * Cancelled shows only with archived tickets, as before.
 */
export type ShownStage = "ideas" | "up_next" | "working" | "done" | "cancelled";

const SHOWN_STAGES: readonly ShownStage[] = ["ideas", "up_next", "working", "done"];

/** The board's columns in order: the four stages, then Cancelled when archived tickets show. */
export function boardColumns(withCancelled: boolean): ShownStage[] {
  return withCancelled ? [...SHOWN_STAGES, "cancelled"] : [...SHOWN_STAGES];
}

export const SHOWN_STAGE_LABELS: Readonly<Record<ShownStage, string>> = {
  ideas: "Ideas",
  up_next: "Up next",
  working: "Working",
  done: "Done",
  cancelled: "Cancelled",
};

/** Where a ticket in Working is: the sub-step its card, strip and status name. */
export type WorkingStep = "refining" | "ready" | "building" | "in_review" | "post_deploy_check";

export const WORKING_STEP_LABELS: Readonly<Record<WorkingStep, string>> = {
  refining: "Refining",
  ready: "Ready",
  building: "Building",
  in_review: "In review",
  post_deploy_check: "Post-deploy check",
};

const WORKING_STEPS: readonly WorkingStep[] = [
  "refining",
  "ready",
  "building",
  "in_review",
  "post_deploy_check",
];

/** A Working column's cards: furthest along first (post-deploy check down to refining). */
export function furthestAlongFirst<T>(bySubStep: Readonly<Record<WorkingStep, readonly T[]>>): T[] {
  return [...WORKING_STEPS].reverse().flatMap((step) => bySubStep[step]);
}

const STORED_WORKING_STEP: Partial<Record<Stage, WorkingStep>> = {
  ready: "ready",
  in_progress: "building",
  ready_for_review: "in_review",
  verifying: "post_deploy_check",
};

/** What the shown stage needs: the stored stage, Up next, and whether refine runs now. */
export interface ShownStageInput {
  stage: Stage;
  upNextRank: Ticket["upNextRank"];
  /** A refine agent task is queued or running on it: a Backlog ticket then shows in Working. */
  refining?: boolean;
}

/**
 * The stage Andy sees for a ticket. A Backlog ticket is in Ideas, or in Up next once it has an
 * Up next place; while refine runs on it, it is Working (Refining). Ready, In progress, Ready for
 * review and Verifying are all Working.
 */
export function shownStage(t: ShownStageInput): ShownStage {
  if (t.stage === "done" || t.stage === "cancelled") return t.stage;
  if (t.stage !== "backlog" || t.refining) return "working";
  return t.upNextRank === null ? "ideas" : "up_next";
}

/** The Working sub-step; null when the ticket isn't in Working. */
export function workingStep(t: ShownStageInput): WorkingStep | null {
  if (t.stage === "backlog") return t.refining ? "refining" : null;
  return STORED_WORKING_STEP[t.stage] ?? null;
}

/**
 * The four-stage name and sub-step in plain words, beside the stored stage (MCP `board` and
 * `status`): `{ shownStage: "Working", workingStep: "Building" }`.
 */
export function shownStageFields(t: ShownStageInput): {
  shownStage: string;
  workingStep: string | null;
} {
  const step = workingStep(t);
  return {
    shownStage: SHOWN_STAGE_LABELS[shownStage(t)],
    workingStep: step ? WORKING_STEP_LABELS[step] : null,
  };
}

/** Whether a run step and status mean refine is in flight (queued or running). */
export function isRefining(run: { step: string; status: string } | null | undefined): boolean {
  return run?.step === "refine" && (run.status === "queued" || run.status === "running");
}
