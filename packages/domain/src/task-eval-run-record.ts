import {
  TASK_EVAL_LIMITS,
  type EventActor,
  type TaskEvalCase,
  type TaskEvalCaseResult,
  type TaskEvalRun,
} from "@andy/contracts";

/**
 * A new task eval run record (ADR-0245): running, every case waiting, on main (no PR, branch or
 * harness commit yet), not weekly. Callers spread in what differs.
 */
export function newEvalRun(
  id: string,
  actor: EventActor,
  trigger: string,
  usable: readonly TaskEvalCase[],
  at: string,
): TaskEvalRun {
  return {
    id,
    status: "running",
    startedBy: actor,
    trigger: trigger.slice(0, TASK_EVAL_LIMITS.reason),
    cases: usable.map((c): TaskEvalCaseResult => ({
      caseId: c.id,
      step: c.step,
      project: c.project,
      ticketKey: c.ticket.key,
      state: "waiting",
      runId: null,
      projectId: null,
      model: null,
      modelVersion: null,
      effort: null,
      costUsd: null,
      turns: null,
      capped: null,
      blocked: null,
      failureCause: null,
      reason: null,
      failedCheck: null,
      criteriaMet: null,
      criteriaTotal: null,
      configuration: null,
      seconds: null,
    })),
    stopReason: null,
    routeKey: null,
    verdict: null,
    harnessSha: null,
    branch: null,
    pullRequest: null,
    waitingPullRequests: [],
    testsChange: true,
    weekly: false,
    configurations: [],
    comparison: null,
    mergedAt: null,
    createdAt: at,
    updatedAt: at,
    endedAt: null,
  };
}
