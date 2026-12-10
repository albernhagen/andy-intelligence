import {
  BuildOutput,
  FixOutput,
  RefineOutput,
  type Project,
  type Run,
  type TaskEvalCase,
  type Ticket,
} from "@andy/contracts";

/**
 * Task evals (AI-700, ADR-0245): helpers for the agent tasks that replay a case. An eval task
 * runs the real step (same procedure, prompt builder, route, effort, limits, sandbox and
 * project checks) on a ticket that exists only in the case file, so it touches no stored ticket
 * and publishes nothing.
 */

/** The case's ticket as a ticket the prompt builders and the router accept; never stored. */
export function evalTicket(c: TaskEvalCase, project: Project, now: Date): Ticket {
  const at = now.toISOString();
  return {
    id: `eval-${c.id}`,
    projectId: project.id,
    key: c.ticket.key,
    type: c.ticket.type,
    parentId: null,
    title: c.ticket.title,
    body: c.ticket.body,
    acceptanceCriteria: c.ticket.acceptanceCriteria,
    assumptions: c.ticket.assumptions,
    stage: c.step === "refine" ? "backlog" : "ready",
    rank: "0",
    size: c.ticket.size,
    sizeReason: null,
    overrides: {},
    needsAttention: false,
    needsYouReason: null,
    dorStatus: c.step === "refine" ? "not_met" : "met",
    blockedBy: [],
    archived: false,
    outOfScope: c.ticket.outOfScope,
    touches: c.ticket.touches,
    upNextRank: null,
    upNextAt: null,
    sentBackReason: null,
    refineAssumptions: [],
    outcome: null,
    milestoneId: null,
    needsCheck: false,
    verification: null,
    risk: null,
    riskReason: null,
    confidence: null,
    confidenceReason: null,
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * Whether an eval task's result has its step's shape; the reason when not. Only the shape:
 * graders judge the work (AI-701). A refine result's cross-ticket rules need stored tickets, so
 * only the schema is checked.
 */
export function evalOutputProblem(run: Run, output: unknown): string | null {
  const schema =
    run.step === "build"
      ? BuildOutput
      : run.step === "fix"
        ? FixOutput
        : run.step === "refine"
          ? RefineOutput
          : null;
  if (!schema) return `a ${run.step} task can't be an eval task`;
  const parsed = schema.safeParse(output);
  return parsed.success ? null : "its result doesn't match the step's result schema";
}
