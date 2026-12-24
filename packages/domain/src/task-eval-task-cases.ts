import {
  ACTIVE_RUN_STATUSES,
  TASK_EVAL_LIMITS,
  TaskEvalCandidate,
  TaskEvalStep,
  notFound,
  type AddTaskEvalCaseResponse,
  type EventActor,
  type Project,
  type Run,
  type RunStore,
  type TaskEvalStore,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";
import { activateCase } from "./task-eval-candidates";

/**
 * Eval cases from past agent tasks (AI-1195, ADR-0530). Andy adds an ended build, refine or fix
 * task of a ticket as a case: pinned to the commit the task started from, active at once, in the
 * same per-project cap as the cases from fixed failures (AI-944), whose oldest retires.
 */

export interface TaskCaseDeps {
  store: Pick<TaskEvalStore, "getCandidate" | "putCandidate" | "listActiveCandidates">;
  tasks: Pick<RunStore, "get">;
  tracker: Pick<WorkTracker, "getProject" | "getTicket">;
  now: () => Date;
}

const NO_TICKET = "This task has no ticket, so a case can't name what it worked on.";

/**
 * Adds the past agent task `runId` of `projectId` as an active case. Owner only. Refused, with
 * the reason, for an eval task, a step a case can't replay (only build, refine, fix), a task
 * still running, without a ticket or without a recorded starting commit, and one already an
 * active case. Over the project's cap, the oldest active case retires, and `message` says which.
 */
export async function addCaseFromTask(
  deps: TaskCaseDeps,
  actor: EventActor,
  projectId: string,
  runId: string,
): Promise<AddTaskEvalCaseResponse> {
  requireCan(actor, "add_eval_case", projectId);
  const task = await deps.tasks.get(runId);
  if (!task || task.projectId !== projectId) throw notFound("run", runId);
  const refusal = taskCaseRefusal(task);
  if (refusal || !task.ticketId) throw new DomainError("invalid_field", refusal ?? NO_TICKET);
  const project = await deps.tracker.getProject(projectId);
  if (!project) throw notFound("project", projectId);
  if (!task.executor?.repo && !project.repos[0]) {
    throw new DomainError("invalid_field", "The project has no repo, so a case can't name one.");
  }
  const ticket = await deps.tracker.getTicket(projectId, task.ticketId);
  if (!ticket) throw new DomainError("invalid_field", "This task's ticket no longer exists.");
  const prior = await deps.store.getCandidate(taskCaseId(projectId, task.id));
  if (prior?.state === "active") {
    throw new DomainError("invalid_field", `This task is already an active case (${prior.id}).`);
  }
  const at = deps.now().toISOString();
  const { accepted, retired } = await activateCase(
    deps.store,
    caseFromTask(project, task, ticket, at),
    actor,
    deps.now,
  );
  return { case: accepted, retired, message: addedMessage(accepted, retired) };
}

/**
 * The steps a past agent task can be added from: the ones a case can replay, but review (AI-1136):
 * a review case needs a PR diff and expected findings, which a past task doesn't record.
 */
const CASE_STEPS: ReadonlySet<string> = new Set(TaskEvalStep.options.filter((s) => s !== "review"));

/**
 * The commit a task's checkout started from, or null when none is recorded. A fix task starts
 * from its red PR head; any other task from what its executor reported (`startSha`).
 */
export function startingCommitOf(run: Pick<Run, "step" | "startSha" | "fixRun">): string | null {
  if (run.step === "fix" && run.fixRun) return run.fixRun.headSha;
  return run.startSha ?? null;
}

/** Why a past task can't become a case, or null when it can. Plain words, for Andy. */
export function taskCaseRefusal(
  run: Pick<Run, "step" | "status" | "startSha" | "fixRun" | "evalCase" | "ticketId">,
): string | null {
  if (run.evalCase) {
    return "This is an eval task: only a ticket's own agent tasks can become cases.";
  }
  if (!CASE_STEPS.has(run.step)) {
    return `Only a build, refine or fix task can become a case; this one is a ${run.step} task.`;
  }
  if (!run.ticketId) return NO_TICKET;
  if (ACTIVE_RUN_STATUSES.includes(run.status)) {
    return "This task hasn't ended yet: add it as a case once it has.";
  }
  if (!startingCommitOf(run)) {
    return "This task has no recorded starting commit, so a case can't be pinned to where it began.";
  }
  return null;
}

/** The case id for a past task: one per task. */
export function taskCaseId(projectId: string, runId: string): string {
  return `${projectId}_task_${runId}`;
}

/**
 * A past agent task as a case, not yet stored: pinned to its starting commit, with its step and
 * PR (a fix task's), no known-good commit and no hidden tests. Call `taskCaseRefusal` first;
 * throws when the task has no starting commit.
 */
export function caseFromTask(
  project: Pick<Project, "id" | "key" | "repos">,
  run: Run,
  ticket: { key: string; title: string },
  at: string,
): TaskEvalCandidate {
  const baseSha = startingCommitOf(run);
  if (!baseSha) throw new Error("caseFromTask: the task has no starting commit");
  return TaskEvalCandidate.parse({
    id: taskCaseId(project.id, run.id),
    source: "agent_task",
    step: run.step,
    runId: run.id,
    projectId: project.id,
    project: project.key,
    ticketKey: ticket.key,
    ticketTitle: ticket.title.slice(0, TASK_EVAL_LIMITS.title),
    failure: null,
    repo: run.executor?.repo ?? project.repos[0],
    pullRequest: run.step === "fix" ? (run.fixRun?.number ?? null) : null,
    baseSha,
    knownGoodSha: null,
    hiddenTests: [],
    state: "candidate",
    stateReason: null,
    acceptedBy: null,
    createdAt: at,
    updatedAt: at,
  });
}

/** What adding a case did, in one or two sentences. */
function addedMessage(c: TaskEvalCandidate, retired: readonly TaskEvalCandidate[]): string {
  const added = `Added ${c.ticketKey}'s ${c.step} task as an eval case, pinned to ${c.baseSha.slice(0, 7)}.`;
  if (retired.length === 0) return added;
  const names = retired.map((r) => r.ticketKey).join(", ");
  const replaced = `${added} It replaced ${names}, the oldest active case${retired.length === 1 ? "" : "s"}: a project keeps at most ${TASK_EVAL_LIMITS.activeCasesPerProject}.`;
  return replaced.slice(0, TASK_EVAL_LIMITS.reason * 2);
}
