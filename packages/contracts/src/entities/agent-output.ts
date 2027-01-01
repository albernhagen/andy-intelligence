import { z } from "zod";
import { Size, TicketType, Urgency } from "./common";
import { AgentFileEdits } from "./agent-files";
import { ResultBlockers } from "./blockers";
import { ResultHandOffs, ResultUnrunChecks } from "./hand-offs";
import { PACKAGE_LIMITS, PackageName, PlanPackages } from "./packages";
import { GoModuleNeeds } from "./packages-go";
import { TouchesOutput } from "./touches";
import { GapConfidence, GapCost } from "./gap";
import { LiveCheck } from "./live-check";
import { webFindingsOf } from "./web-search";
import { siblingDependencyIssues } from "./sibling-dependencies";
import { RefineScores } from "./scores";
import { questionLine, recommendationIsAnOption, refineQuestionFields } from "./question-format";
import { SCOPE_LIMITS, REFINE_REASON_MAX, EpicOutcome } from "./ticket";

/**
 * What a refine run returns (ARCHITECTURE §4.3, ADR-0075): a short report, an outcome, and the
 * gaps it found, each rated so the control plane (not the model) decides what becomes a question. Untrusted agent output, so every field is capped (ADR-0028). The executor hands the
 * agent the same shape as `platform/procedures/refine.schema.json`; this schema is the check.
 */
export const REFINE_LIMITS = {
  maxGaps: 10,
  /**
   * Same for an epic (M4.3): a split child that is still too big splits again when refined and stays
   * under the epic, so 5 keeps one result reviewable without capping the epic's size.
   */
  maxChildren: 5,
  title: 200,
  reason: REFINE_REASON_MAX,
  body: 4000,
  maxCriteria: 20,
  criterion: 500,
  summary: 4000,
  text: 500,
  maxOptions: 5,
  option: 200,
  maxAssumptions: 5,
  assumption: 300,
  sizeReason: 300,
  maxScopeItems: SCOPE_LIMITS.maxItems,
  scopeItem: SCOPE_LIMITS.item,
} as const;

const capped = (max: number) => z.string().trim().min(1).max(max);

export const RefineGap = z
  .strictObject({
    /** One plain question Andy can answer without reading the ticket (AI-73: question format). */
    question: questionLine(REFINE_LIMITS.text),
    /** The default refine would go with. Recorded if the gap becomes an assumption. */
    assumption: capped(REFINE_LIMITS.assumption),
    /** `context`, `options` as `{label, consequence}`, `recommendation` with a reason. */
    ...refineQuestionFields(REFINE_LIMITS.maxOptions),
    cost: GapCost,
    confidence: GapConfidence,
    urgency: Urgency.default("normal"),
  })
  .superRefine(recommendationIsAnOption);
export type RefineGap = z.infer<typeof RefineGap>;

/**
 * One ticket a split creates. `blockedBy` holds the 0-based indexes of sibling children it waits
 * on (M4.3, ARCHITECTURE workflow §4.4); `RefineOutput` checks they name other children and form
 * no cycle. Both new fields default to empty, so a result without them still parses.
 */
export const RefineChild = z.strictObject({
  title: capped(REFINE_LIMITS.title),
  body: capped(REFINE_LIMITS.body),
  blockedBy: z
    .array(
      z
        .number()
        .int()
        .min(0)
        .max(REFINE_LIMITS.maxChildren - 1),
    )
    .max(REFINE_LIMITS.maxChildren - 1)
    .default([]),
  touches: TouchesOutput.default([]),
});
export type RefineChild = z.infer<typeof RefineChild>;

/** `ready`: use the gaps. `send_back`: too vague, needs `reason`. `split`: too big, needs `children`. */
export const RefineOutcome = z.enum(["ready", "send_back", "split"]);
export type RefineOutcome = z.infer<typeof RefineOutcome>;

export const RefineOutput = z
  .strictObject({
    summary: capped(REFINE_LIMITS.summary),
    /** Refine's proposals; each written only where the ticket's field is empty, so Andy's values win. */
    type: TicketType,
    size: Size,
    sizeReason: capped(REFINE_LIMITS.sizeReason),
    ...RefineScores,
    outOfScope: z.array(capped(REFINE_LIMITS.scopeItem)).max(REFINE_LIMITS.maxScopeItems),
    touches: TouchesOutput,
    /** Written only where the ticket has none, like the proposals above. */
    body: capped(REFINE_LIMITS.body).nullable(),
    acceptanceCriteria: z.array(capped(REFINE_LIMITS.criterion)).max(REFINE_LIMITS.maxCriteria),
    /**
     * ADR-0270: the criteria (copied word for word from the ticket's, or from `acceptanceCriteria`
     * above when the ticket has none) a post-deploy check can see on the live app without signing
     * in. Empty: none can. Null (an older result): not judged, so nothing is written.
     */
    postDeployCriteria: z
      .array(capped(REFINE_LIMITS.criterion))
      .max(REFINE_LIMITS.maxCriteria)
      .nullable()
      .default(null),
    /**
     * For an epic: what is true when it is done, one sentence (ADR-0108). Stored only when the epic
     * has none. Defaults to null so a result without it still parses.
     */
    epicOutcome: EpicOutcome.nullable().default(null),
    /**
     * AI-1468 (ADR-0733): the ticket asks what really happened, not for a change: what to read to
     * answer it. Null for every other ticket; absent in results from before it.
     */
    liveCheck: LiveCheck.nullable().optional(),
    /** AI-1472: facts from its web searches, each with its source; read leniently. */
    webFindings: z.unknown().transform(webFindingsOf).optional(),
    outcome: RefineOutcome,
    /** One line for Andy: why it went back, or why it was split. */
    reason: capped(REFINE_LIMITS.reason).nullable(),
    children: z.array(RefineChild).max(REFINE_LIMITS.maxChildren),
    gaps: z.array(RefineGap).max(REFINE_LIMITS.maxGaps),
    /** AI-669: what in its environment stopped it; optional, read leniently. */
    blockers: ResultBlockers,
  })
  .superRefine((o, ctx) => {
    if (o.outcome !== "ready" && !o.reason) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: `${o.outcome} needs a reason` });
    }
    if (o.outcome === "split" && o.children.length === 0) {
      ctx.addIssue({ code: "custom", path: ["children"], message: "split needs children" });
    }
    for (const message of siblingDependencyIssues(o.children)) {
      ctx.addIssue({ code: "custom", path: ["children"], message });
    }
  });
export type RefineOutput = z.infer<typeof RefineOutput>;

/**
 * What a build run returns (M1.8a: Build run, ADR-0063): its plan, written read-only before any
 * edit, what it did differently, and the checks it ran. Untrusted agent output, every field
 * capped (ADR-0028). `platform/procedures/build.schema.json` is the agent's copy; this is the check.
 */
export const BUILD_LIMITS = {
  summary: 4000,
  item: 500,
  path: 300,
  maxFiles: 50,
  maxSteps: 20,
  maxTests: 20,
  maxAlternatives: 5,
  maxDeviations: 10,
  maxChecks: 10,
  /** Tracked paths the executor deletes outside the sandbox (AI-655, ADR-0235). */
  maxDeletes: 20,
  command: 200,
  checkOutput: 2000,
  /** One release-note field (AI-663); the publish step cuts it to its word cap (ADR-0121). */
  releaseNoteField: 400,
  /** Packages one ticket's plan may name for the trusted install step (AI-386, ADR-0156). */
  maxPackages: PACKAGE_LIMITS.maxPackages,
  /** The pre-push review's finding counts and the findings it left open (AI-724). */
  maxReviewCount: 100,
  maxReviewOpen: 10,
} as const;

export const BuildPlan = z.strictObject({
  files: z.array(capped(BUILD_LIMITS.path)).min(1).max(BUILD_LIMITS.maxFiles),
  steps: z.array(capped(BUILD_LIMITS.item)).min(1).max(BUILD_LIMITS.maxSteps),
  tests: z.array(capped(BUILD_LIMITS.item)).max(BUILD_LIMITS.maxTests),
  riskiestStep: capped(BUILD_LIMITS.item),
  rejectedAlternatives: z.array(capped(BUILD_LIMITS.item)).max(BUILD_LIMITS.maxAlternatives),
  /** AI-386: packages the work needs; AI-769: nothing installs them, so the build also stops. */
  packages: PlanPackages.default([]),
});
export type BuildPlan = z.infer<typeof BuildPlan>;

export const BuildCheck = z.strictObject({
  command: capped(BUILD_LIMITS.command),
  passed: z.boolean(),
  /** The last lines of its output. */
  output: z.string().max(BUILD_LIMITS.checkOutput),
});
export type BuildCheck = z.infer<typeof BuildCheck>;

/**
 * The PR's release-note block (ADR-0121, AI-663): the build PR's description carries it so a
 * managed repo's required `release-note` check passes. Word caps are applied when it is written.
 */
export const BuildReleaseNote = z.strictObject({
  whatChanged: capped(BUILD_LIMITS.releaseNoteField),
  howItWorks: capped(BUILD_LIMITS.releaseNoteField),
  /** Results before AI-1129 only: the line now comes from the Andy-only `handOffs`. */
  needsYou: capped(BUILD_LIMITS.releaseNoteField).optional(),
});
export type BuildReleaseNote = z.infer<typeof BuildReleaseNote>;

/**
 * The build's review of its own diff before it stopped (AI-724, `pre-push-review.md`): how many
 * findings it raised, how many it fixed, and each one left open with the reason.
 */
export const BuildSelfReview = z.strictObject({
  findings: z.number().int().min(0).max(BUILD_LIMITS.maxReviewCount),
  fixed: z.number().int().min(0).max(BUILD_LIMITS.maxReviewCount),
  open: z.array(capped(BUILD_LIMITS.item)).max(BUILD_LIMITS.maxReviewOpen),
});
export type BuildSelfReview = z.infer<typeof BuildSelfReview>;

export const BuildOutput = z.strictObject({
  summary: capped(BUILD_LIMITS.summary),
  plan: BuildPlan,
  deviations: z.array(capped(BUILD_LIMITS.item)).max(BUILD_LIMITS.maxDeviations),
  verification: z.array(BuildCheck).min(1).max(BUILD_LIMITS.maxChecks),
  /** Bug tickets: the test files that fail before the fix; committed first (ADR-0063). */
  failingTestFiles: z.array(capped(BUILD_LIMITS.path)).max(BUILD_LIMITS.maxTests),
  /**
   * AI-386: packages the build needed that the repo doesn't have; the build stops instead of
   * working around them and the ticket asks Andy to add them (AI-769: no plan step installs them).
   */
  neededPackages: z.array(PackageName).max(PACKAGE_LIMITS.maxPackages).default([]),
  /** AI-1474: Go modules the build needed that the repo doesn't have; it stops for them too. */
  neededGoModules: GoModuleNeeds.default([]),
  /**
   * AI-655 (ADR-0235): tracked paths to delete that the sandbox keeps read-only (IDE folders such
   * as `.idea/`); the executor deletes them after the agent, outside the sandbox, unless protected.
   */
  deletePaths: z.array(capped(BUILD_LIMITS.path)).max(BUILD_LIMITS.maxDeletes).default([]),
  /** AI-663: the PR's release note; absent on results written before it (a title note stands in). */
  releaseNote: BuildReleaseNote.optional(),
  /** AI-724: the pre-push review; absent on results written before it. */
  selfReview: BuildSelfReview.optional(),
  /** AI-669 (ADR-0241): what in its environment stopped it; optional, read leniently. */
  blockers: ResultBlockers,
  /**
   * AI-989: steps left over for a later task or for Andy, each marked who can do it; read
   * leniently, absent (results written before it) reads as none.
   */
  handOffs: ResultHandOffs,
  /** AI-1557: checks its sandbox couldn't run; read leniently, absent reads as none. */
  unrunChecks: ResultUnrunChecks,
  /** AI-1575 (ADR-0792): the edits it keeps to agent rules files, each with the rule or command that changed. */
  agentFileEdits: AgentFileEdits,
});
export type BuildOutput = z.infer<typeof BuildOutput>;
