import {
  CONFIG_PROPOSAL_MAX_EXAMPLES,
  CONFIG_PROPOSAL_MAX_TASKS,
  TASK_PROPOSAL_EXAMPLE_CHARS,
  TaskProposalDiff,
  type Run,
  type RunStep,
  type ScorerId,
  type Size,
  type TaskCause,
  type TaskImpact,
} from "@andy/contracts";
import { CHAT_STEPS } from "./chat-route";
import { RETIRED_STEPS } from "./step-groups";
import { taskImpact } from "./config-proposals-impact";
import { flattenUntrusted } from "./untrusted-text";

/**
 * Config proposals from agent tasks (AI-459): a cause that repeats on `minTasks` or more of a
 * project's recently ended agent tasks, on the same step, yields one pending proposal to add a
 * rule to the project's `AGENTS.md`. Causes come from each task record's structured fields
 * (status, metrics, cost, scorer grades); the error text only picks between fixed causes and is
 * never copied, and summaries, prompts and transcripts are not read. A failed scorer grade's
 * reasoning (AI-1259) is quoted only in the proposal's examples, flattened and capped, never in its
 * text. No model is called: the rule text per cause is fixed here. Nothing applies a proposal.
 */

/** Caps and thresholds (ADR-0028). */
export const TASK_PROPOSAL_LIMITS = {
  /** A cause must appear on this many distinct agent tasks of one step. */
  minTasks: 3,
  /** Ended agent tasks read per sweep (one capped query). */
  maxTasks: 200,
  /** Only tasks that ended within this many days count. */
  windowDays: 30,
  /** Tickets read per sweep, for their key and size (one read each, newest tasks first). */
  maxTicketReads: 100,
  /**
   * Decisions looked up per sweep (one read each, only for kinds on `minTasks`+ tasks). At least
   * steps × causes, so every repeated kind is looked up each sweep and none waits behind a page
   * (a test checks the product).
   */
  maxDecisionLookups: 162,
  /** Model calls per sweep: none, causes and rule text are fixed. */
  maxModelCalls: 0,
  /** A task costs "well above the norm" at this many times its step and size's median. */
  costFactor: 3,
  /** The median needs this many priced tasks of the same step and size. */
  minCostSamples: 5,
} as const;

export type TaskProposalLimits = { [K in keyof typeof TASK_PROPOSAL_LIMITS]: number };

/** What a sweep knows about a task's ticket. */
export interface TaskTicket {
  key: string;
  size: Size | null;
}

export interface TaskProposal {
  dedupeKey: string;
  diff: TaskProposalDiff;
  reason: string;
}

const NOT_COUNTED: ReadonlySet<RunStep> = new Set<RunStep>([...CHAT_STEPS, ...RETIRED_STEPS]);

/**
 * Chat turns (`CHAT_STEPS`) are direct model calls, not agent tasks (ADR-0171), and retired steps
 * (`RETIRED_STEPS`, e.g. Shape an idea, AI-779) start nothing new: neither is counted.
 */
export function isAgentTask(run: Run): boolean {
  return !NOT_COUNTED.has(run.step);
}

/** `<step>-<cause>`: the group a task falls in, and the proposal's `kind`. */
export function taskKind(step: RunStep, cause: TaskCause): string {
  return `${step}-${cause}`;
}

/** One pending proposal per project, target file and kind. */
export function taskProposalKey(projectId: string, file: string, kind: string): string {
  return `agent-tasks:${projectId}:${file}:${kind}`;
}

const TIMED_OUT = /deadline|timed out/i;
const REJECTED = /rejected|wasn't recorded|doesn't match/i;

function failureCause(run: Run): TaskCause | null {
  if (run.status !== "failed") return null;
  const error = run.error ?? "";
  if (TIMED_OUT.test(error)) return "timed-out";
  if (REJECTED.test(error)) return "result-rejected";
  // Anything else (no credential, an outage, a cancelled ticket) is not an agent lesson.
  return null;
}

/** The cause a failed grade from each scorer counts as (AI-1259). */
export const SCORER_CAUSE: Record<ScorerId, TaskCause> = {
  code_quality: "failed-code-quality",
  efficiency: "failed-efficiency",
  procedure_compliance: "failed-procedure",
};

/** The scorer whose failed grade a cause counts; null for a cause that isn't a scorer's. */
export function scorerOfCause(cause: TaskCause): ScorerId | null {
  return (Object.keys(SCORER_CAUSE) as ScorerId[]).find((s) => SCORER_CAUSE[s] === cause) ?? null;
}

/** The scorers that failed the task, once each; none for older or unsampled tasks. */
function failedScorers(run: Run): ScorerId[] {
  return [...new Set(run.scorerGrades.filter((g) => !g.passed).map((g) => g.scorer))];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Median cost per `<step>:<size>`, only where `minCostSamples` priced tasks exist. */
export function costNorms(
  runs: readonly Run[],
  tickets: ReadonlyMap<string, TaskTicket>,
  minCostSamples: number,
): Map<string, number> {
  const costs = new Map<string, number[]>();
  for (const run of runs) {
    const size = run.ticketId ? tickets.get(run.ticketId)?.size : null;
    if (!size || run.costUsd === null) continue;
    const key = `${run.step}:${size}`;
    costs.set(key, [...(costs.get(key) ?? []), run.costUsd]);
  }
  const norms = new Map<string, number>();
  for (const [key, values] of costs) {
    if (values.length >= minCostSamples) norms.set(key, median(values));
  }
  return norms;
}

/** Every cause one task record shows. */
export function taskCauses(
  run: Run,
  tickets: ReadonlyMap<string, TaskTicket>,
  norms: ReadonlyMap<string, number>,
  costFactor: number,
): TaskCause[] {
  const causes: TaskCause[] = [];
  const failed = failureCause(run);
  if (failed) causes.push(failed);
  if (run.metrics?.ciGreenFirstTry === false) causes.push("ci-red-first-try");
  if ((run.metrics?.reviewFailures.length ?? 0) > 0) causes.push("review-blocked");
  if ((run.metrics?.reworks ?? 0) > 0 || run.outcome === "reworked") causes.push("reworked");
  const size = run.ticketId ? tickets.get(run.ticketId)?.size : null;
  const norm = size ? norms.get(`${run.step}:${size}`) : undefined;
  if (norm !== undefined && norm > 0 && run.costUsd !== null && run.costUsd >= norm * costFactor) {
    causes.push("cost-above-norm");
  }
  for (const scorer of failedScorers(run)) causes.push(SCORER_CAUSE[scorer]);
  return causes;
}

/**
 * Tasks per kind, newest first as given. `decidedAt` maps a kind to Andy's last decision on its
 * proposal: only tasks that ended after it count, so a decided kind comes back only when it
 * recurs on `minTasks` new tasks.
 */
export function tasksByKind(
  projectId: string,
  runs: readonly Run[],
  tickets: ReadonlyMap<string, TaskTicket>,
  limits: TaskProposalLimits = TASK_PROPOSAL_LIMITS,
  decidedAt: ReadonlyMap<string, string> = new Map(),
): Map<string, { step: RunStep; cause: TaskCause; runs: Run[] }> {
  const mine = runs.filter((r) => r.projectId === projectId && isAgentTask(r));
  const norms = costNorms(mine, tickets, limits.minCostSamples);
  const byKind = new Map<string, { step: RunStep; cause: TaskCause; runs: Run[] }>();
  for (const run of mine) {
    for (const cause of taskCauses(run, tickets, norms, limits.costFactor)) {
      const kind = taskKind(run.step, cause);
      const decided = decidedAt.get(kind);
      if (decided !== undefined && Date.parse(run.endedAt ?? "") <= Date.parse(decided)) continue;
      const group = byKind.get(kind) ?? { step: run.step, cause, runs: [] };
      group.runs.push(run);
      byKind.set(kind, group);
    }
  }
  return byKind;
}

/** Kinds on `minTasks`+ tasks, most widespread first: the ones whose decisions matter. */
export function repeatedTaskKinds(
  groups: ReadonlyMap<string, { runs: Run[] }>,
  minTasks: number,
): string[] {
  return [...groups.entries()]
    .filter(([, g]) => g.runs.length >= minTasks)
    .sort(([ka, a], [kb, b]) => b.runs.length - a.runs.length || ka.localeCompare(kb))
    .map(([kind]) => kind);
}

/**
 * The pure rule: one proposal per kind seen on `minTasks`+ tasks, most widespread first, at
 * most `maxNew`. `only` (when given) limits it to kinds whose decision was looked up.
 */
export function proposeFromTasks(
  projectId: string,
  file: string,
  runs: readonly Run[],
  tickets: ReadonlyMap<string, TaskTicket>,
  maxNew: number,
  limits: TaskProposalLimits = TASK_PROPOSAL_LIMITS,
  decidedAt: ReadonlyMap<string, string> = new Map(),
  only: ReadonlySet<string> | null = null,
): TaskProposal[] {
  const groups = tasksByKind(projectId, runs, tickets, limits, decidedAt);
  const perStep = new Map<string, number>();
  for (const r of runs) {
    if (r.projectId === projectId && isAgentTask(r)) {
      perStep.set(r.step, (perStep.get(r.step) ?? 0) + 1);
    }
  }
  return repeatedTaskKinds(groups, limits.minTasks)
    .filter((kind) => only === null || only.has(kind))
    .slice(0, maxNew)
    .map((kind) => {
      const group = groups.get(kind)!;
      const impact = taskImpact(
        group.step,
        CAUSE_TEXT[group.cause].what,
        group.runs,
        perStep.get(group.step) ?? group.runs.length,
        group.runs.flatMap((r) => (r.ticketId ? [r.ticketId] : [])),
        limits.windowDays,
      );
      return proposal(projectId, file, kind, group.step, group.cause, group.runs, tickets, impact);
    });
}

/** What each cause means, and the rule proposed for it. Fixed text: nothing an agent wrote. */
export const CAUSE_TEXT: Record<TaskCause, { what: string; rule: string }> = {
  "timed-out": {
    what: "ran past their time limit",
    rule: "Keep a task inside its time limit: make the smallest change that meets the ticket, and report what is left instead of running out of time.",
  },
  "result-rejected": {
    what: "returned a result that was rejected or not recorded",
    rule: "Before finishing, check the result against the step's result schema; a result that doesn't match it is thrown away.",
  },
  "ci-red-first-try": {
    what: "had a required check fail on the first try",
    rule: "Before opening a PR, run the repo's lint, type check, tests and build, and fix every failure first.",
  },
  "review-blocked": {
    what: "had a review check fail",
    rule: "Before opening a PR, review the change yourself against the security and adversarial review procedures and fix what they would flag.",
  },
  reworked: {
    what: "were sent back for rework",
    rule: "Before finishing, re-read the ticket's acceptance criteria and check each one is met and tested.",
  },
  "cost-above-norm": {
    what: "cost well above the norm for their ticket size",
    rule: "Load only the files the task needs, search instead of reading whole files, and stop and ask when the work grows past the ticket's size.",
  },
  "failed-code-quality": {
    what: "failed the code quality scorer",
    rule: "Before finishing, read your diff as a reviewer would: keep it small, follow the code's existing patterns, and test the behavior it changes.",
  },
  "failed-efficiency": {
    what: "failed the efficiency scorer",
    rule: "Plan before acting: read only what the task needs, don't repeat a step that already worked, and stop once the acceptance criteria are met.",
  },
  "failed-procedure": {
    what: "failed the procedure compliance scorer",
    rule: "Follow the step's procedure in order: run every step it names, including the checks and the self-review, before returning the result.",
  },
};

/**
 * The failed grades' reasoning for a scorer cause, newest task first: untrusted model text, each
 * flattened to one plain line and capped, at most `CONFIG_PROPOSAL_MAX_EXAMPLES`. Empty for any
 * other cause.
 */
export function scorerExamples(cause: TaskCause, runs: readonly Run[]): string[] {
  const scorer = scorerOfCause(cause);
  if (!scorer) return [];
  return runs
    .flatMap((r) => r.scorerGrades.filter((g) => g.scorer === scorer && !g.passed))
    .map((g) => flattenUntrusted(g.reasoning, TASK_PROPOSAL_EXAMPLE_CHARS))
    .filter((t) => t.length > 0)
    .slice(0, CONFIG_PROPOSAL_MAX_EXAMPLES);
}

function proposal(
  projectId: string,
  file: string,
  kind: string,
  step: RunStep,
  cause: TaskCause,
  runs: readonly Run[],
  tickets: ReadonlyMap<string, TaskTicket>,
  impact: TaskImpact,
): TaskProposal {
  const tasks = runs.slice(0, CONFIG_PROPOSAL_MAX_TASKS).map((r) => ({
    runId: r.id,
    ticketKey: (r.ticketId ? tickets.get(r.ticketId)?.key : null) ?? null,
  }));
  // Ticket keys where known (a ticket named once), else the task's id.
  const refs = [...new Set(tasks.map((t) => t.ticketKey ?? `task ${t.runId}`))].join(", ");
  const { what, rule } = CAUSE_TEXT[cause];
  const proposedText = [
    `## Agent task lesson: ${step} tasks that ${what}`,
    "",
    `${runs.length} of the project's recent ${step} agent tasks ${what} (${refs}). ${rule}`,
  ].join("\n");
  return {
    dedupeKey: taskProposalKey(projectId, file, kind),
    diff: TaskProposalDiff.parse({
      source: "agent_tasks",
      file,
      kind,
      step,
      cause,
      proposedText,
      tasks,
      impact,
      examples: scorerExamples(cause, runs),
    }),
    reason: impact.problem,
  };
}
