import { checkDor } from "./dor";
import {
  BuildOutput,
  FixOutput,
  RefineOutput,
  TaskEvalStep,
  type ChangedFile,
  type Listing,
  type Project,
  type PullRequest,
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
 * AI-884: the platform repo's harness paths. A PR changing one gets a task eval run on its head.
 * `dir/**`: anything under the folder; `name-*`: any file in that folder whose name starts so.
 */
export const HARNESS_PATHS = [
  "platform/procedures/**",
  "platform/evals/**",
  ".github/workflows/claude-executor.yml",
  "scripts/executor-*",
] as const;

/** Whether `path` matches one of `HARNESS_PATHS`. */
export function isHarnessPath(path: string): boolean {
  return HARNESS_PATHS.some((pattern) => {
    if (pattern.endsWith("/**")) return path.startsWith(pattern.slice(0, -"**".length));
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      return path.startsWith(prefix) && !path.slice(prefix.length).includes("/");
    }
    return path === pattern;
  });
}

/**
 * Whether a PR's changed files touch the harness: a changed, added, removed or renamed-from path
 * matches. A listing cut short counts as yes: the files not listed may match.
 */
export function changesHarness(files: Listing<ChangedFile>): boolean {
  if (!files.complete) return true;
  return files.items.some(
    (f) => isHarnessPath(f.path) || (f.previousPath !== null && isHarnessPath(f.previousPath)),
  );
}

/**
 * AI-884: the files a PR run reads from the PR head (`procedureSha`): the procedure and result
 * schema of each step a case replays (`TaskEvalStep`). Everything else stays main's.
 */
const READ_FROM_HEAD: ReadonlySet<string> = new Set(
  TaskEvalStep.options.flatMap((step) => [
    `platform/procedures/${step}.md`,
    `platform/procedures/${step}.schema.json`,
  ]),
);

/**
 * AI-884: whether a PR run would test the PR's change: it changed a file in `READ_FROM_HEAD`.
 * False also for a listing cut short: the change can't be shown to be read.
 */
export function changeReadFromHead(files: Listing<ChangedFile>): boolean {
  if (!files.complete) return false;
  const read = (path: string | null) => path !== null && READ_FROM_HEAD.has(path);
  return files.items.some((f) => read(f.path) || read(f.previousPath));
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
