import { checkDor } from "./dor";
import {
  BuildOutput,
  FixOutput,
  RefineOutput,
  ReviewEvalOutput,
  TaskEvalStep,
  type ChangedFile,
  type Listing,
  type Project,
  type PullRequest,
  type Run,
  type TaskEvalCase,
  type Ticket,
} from "@andy/contracts";
import { CASE_PROCEDURES } from "./task-eval-reviews";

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
    postDeployCriteria: null,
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
    queuedStep: null,
    queuedAt: null,
    sentBackReason: null,
    refineAssumptions: [],
    outcome: null,
    milestoneId: null,
    needsCheck: false,
    urgent: false,
    sourceTicketId: null,
    verification: null,
    risk: null,
    riskReason: null,
    confidence: null,
    confidenceReason: null,
    productImpact: null,
    productImpactReason: null,
    architectureImpact: null,
    architectureImpactReason: null,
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
          : run.step === "review"
            ? ReviewEvalOutput // AI-1136: the shape both review schemas share
            : null;
  if (!schema) return `a ${run.step} task can't be an eval task`;
  const parsed = schema.safeParse(output);
  return parsed.success ? null : "its result doesn't match the step's result schema";
}

/**
 * AI-701: a refine eval's Definition of Ready check, on the refined ticket alone: refine marked
 * it ready, and its type, criteria (EARS for a feature), size and size reason meet the checklist.
 * Its questions aren't counted: a replay has no one to answer them. The reason when not ready.
 */
export function refineReadyProblem(output: unknown): string | null {
  const parsed = RefineOutput.safeParse(output);
  if (!parsed.success) return null; // evalOutputProblem already failed it
  const out = parsed.data;
  if (out.outcome !== "ready")
    return `Refine didn't mark the ticket ready (outcome: ${out.outcome}).`;
  const dor = checkDor(
    {
      type: out.type,
      // A null body means refine kept the ticket's own, which the case's ticket holds.
      body: out.body ?? "(kept)",
      acceptanceCriteria: out.acceptanceCriteria,
      size: out.size,
      sizeReason: out.sizeReason,
    },
    0,
  );
  return dor.met
    ? null
    : `The refined ticket doesn't meet the Ready checklist: missing ${dor.missing.join(", ")}.`;
}

/**
 * AI-884: the files a PR run reads from the PR head (`procedureSha`): the procedure and result
 * schema each case reads (`TaskEvalStep`; AI-1136: a review case, its agent's), by path.
 * Everything else stays main's, so since AI-1154 (ADR-0482) only a PR changing one of these
 * starts a run.
 */
const READ_FROM_HEAD: ReadonlyMap<string, string> = new Map(
  TaskEvalStep.options
    .flatMap((step) => CASE_PROCEDURES[step])
    .flatMap((name) => [
      [`platform/procedures/${name}.md`, name] as const,
      [`platform/procedures/${name}.schema.json`, name] as const,
    ]),
);

/**
 * AI-1135: the agent rules every case's agent reads: `AGENTS.md` at the root or in any folder
 * (`CLAUDE.md` is a symlink to it). The executor lays the PR head's copies over a platform-repo
 * case's checkout, so a change to one is read by every case on the platform repo.
 */
const AGENT_RULES = /(^|\/)AGENTS\.md$/;

/** The procedures a changed path is read for: its own, or every case's for agent rules. */
function proceduresOfPath(path: string): readonly string[] {
  const name = READ_FROM_HEAD.get(path);
  if (name) return [name];
  return AGENT_RULES.test(path)
    ? TaskEvalStep.options.flatMap((step) => CASE_PROCEDURES[step])
    : [];
}

/**
 * AI-884: whether a PR run would test the PR's change: it changed a file in `READ_FROM_HEAD`
 * or agent rules (`AGENT_RULES`, AI-1135).
 * False also for a listing cut short: the change can't be shown to be read.
 */
export function changeReadFromHead(files: Listing<ChangedFile>): boolean {
  return (proceduresReadFromHead(files)?.size ?? 0) > 0;
}

/**
 * AI-1136: the procedures (`procedureOf` names) whose files the PR changed, so its run takes
 * only the cases that read them. Null for a listing cut short: what changed isn't known, so the
 * run takes every case.
 */
export function proceduresReadFromHead(files: Listing<ChangedFile>): ReadonlySet<string> | null {
  if (!files.complete) return null;
  const names = new Set<string>();
  for (const f of files.items) {
    for (const path of [f.path, f.previousPath]) {
      for (const name of path === null ? [] : proceduresOfPath(path)) names.add(name);
    }
  }
  return names;
}

/**
 * AI-884: why a platform PR gets no eval run on its own, or null when it may: it must be open,
 * ready for review (not a draft), from the platform repo itself (never a fork) and into its
 * default branch.
 */
export function prEvalRefusal(
  pr: Pick<PullRequest, "state" | "draft" | "fromFork" | "intoDefaultBranch">,
): string | null {
  if (pr.state !== "open") return "the PR isn't open";
  if (pr.draft) return "the PR is a draft";
  if (pr.fromFork) return "the PR comes from a fork";
  if (!pr.intoDefaultBranch) return "the PR doesn't target the default branch";
  return null;
}
