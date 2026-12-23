import { z } from "zod";
import { Worker } from "./worker";
import { AGENT_TOKEN_ENVIRONMENT } from "./agent-token";
import {
  Actor,
  HarnessKey,
  Id,
  PolicyScope,
  ProviderKey,
  Route,
  RunStep,
  Size,
  Stage,
  TicketType,
  TierKey,
  Timestamp,
  Urgency,
} from "./common";
import { projectDispatchFields } from "./dispatch-caps";
import { projectCheckCommandFields } from "./check-commands";
import { projectAutoPlanFields } from "./auto-plan";
import { projectNotifyFields } from "./notify-email";
import { projectOnboardingFields } from "./onboarding";
import { configChangeProposalFields } from "./config-proposals";
import { RunCostFields } from "./cost";
import { runInFlightFields } from "./in-flight";
import { runFixFields } from "./ci-fix";
import { runSyncFields } from "./sync";
import { BLOCKER_LIMITS, ResultBlockers, RunBlocker } from "./blockers";
import { ResultHandOffs } from "./hand-offs";
import { EpicE2e } from "./integrate";
import { PACKAGE_LIMITS, PackageName, PlanPackages } from "./packages";
import { runIdeaFields } from "./ideate";
import { runVerifyFields } from "./verify";
import { PreviewCheckRequest, runPreviewCheckFields } from "./preview-check";
import { runFetchHostFields } from "./fetch-host";
import { projectSectionFields } from "./sections";
import { projectSectionChatFields } from "./section-chat";
import { projectPlanChangeFields } from "./plan-change";
import { projectRefineChatFields } from "./refine-chat";
import { TouchesOutput } from "./touches";
import { GapConfidence, GapCost } from "./gap";
import { runRouteFields } from "./routing";
import { ProjectSpendCaps } from "./spend-caps";
import { MilestoneId } from "./milestone";
import { runMilestoneFields } from "./review-finding";
import { runEvalFields } from "./task-evals";
import { runImproveFields } from "./change-records";
import { projectSystemReviewFields } from "./system-review";
import { MergeMode, MergeModeChoice } from "./merge-mode";
import { siblingDependencyIssues } from "./sibling-dependencies";
import { RefineScores, TicketScores } from "./scores";
import {
  questionFormatFields,
  questionLine,
  recommendationIsAnOption,
  refineQuestionFields,
} from "./question-format";

export * from "./exports.gen";

/** ARCHITECTURE §5 — domain model. Vendor concepts must not appear here. */

export const AutonomyLevel = z.enum(["autonomous", "gated", "manual"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevel>;

/**
 * Which tickets' agent PRs the control plane merges on its own when the gate passes (ADR-0050):
 * none, S, S and M, or all. The gate's vetoes apply under every policy.
 */
export const AutoMerge = z.enum(["none", "s", "s-and-m", "all"]);
export type AutoMerge = z.infer<typeof AutoMerge>;

/**
 * Where a project's releases go (ADR-0050, AI-160: M6.2): `prod-only` (one prod project plus PR
 * previews; the default) or `dev-and-prod` (dev first, then a promote to prod). Nothing deploys
 * from it yet; M6 slices read it.
 */
export const EnvironmentPolicy = z.enum(["prod-only", "dev-and-prod"]);
export type EnvironmentPolicy = z.infer<typeof EnvironmentPolicy>;

/**
 * How a project ships (ADR-0114, AI-387: M6.21): `none` (the default; it does not deploy) or
 * `cloud-run`. `environments` is read only when it is `cloud-run`. Not a Deployment record's
 * `kind` (deploy, promote or rollback). Not `none` turns on Verifying (ADR-0114) and releases.
 */
export const DeployKind = z.enum(["none", "cloud-run"]);
export type DeployKind = z.infer<typeof DeployKind>;

export const Project = z.object({
  id: Id,
  name: z.string().min(1),
  repos: z.array(z.string().min(1)),
  /** Ticket key prefix, e.g. "AI". */
  key: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/),
  gcpDevProjectId: z.string().nullable(),
  gcpProdProjectId: z.string().nullable(),
  autonomy: AutonomyLevel,
  monthlyBudgetUsd: z.number().nonnegative().nullable(),
  enabled: z.boolean(),
  /** Refine starts on its own for tickets entering Up next and answered ones (ADR-0075); default on. */
  autoRefine: z.boolean().default(true),
  /**
   * A security alert group with a fix starts its bump ticket in Up next on its own (AI-518),
   * deduped and capped per day; default on. Off: the inbox row's Start bump is the trigger.
   */
  autoBump: z.boolean().default(true),
  /**
   * A platform catch-up that applies to the project's repos opens its ticket in Up next on its own
   * (AI-522), once per entry and capped per day; default on. Off: Start catch-up is the trigger.
   */
  autoCatchUp: z.boolean().default(true),
  /**
   * Autopilot (AI-717, ADR-0247): the platform takes the recommended action itself on Needs-you
   * items where Andy's only job is pressing the main button, logged with Undo and capped per day.
   * On by default (automation by default); spend, secrets, cloud, kept-path merges and goal
   * changes always wait for Andy.
   */
  autopilot: z.boolean().default(true),
  /**
   * Auto-plan (AI-546, ADR-0209): the current approved milestone's epics and their breakdowns
   * are drafted on their own, capped per day; drafts wait for Andy. On for new projects.
   */
  ...projectAutoPlanFields,
  /**
   * Weekly system reviews (AI-588, ADR-0221): architecture, design and product, each on by default
   * and switched off per project. Stored before AI-588: every type on.
   */
  ...projectSystemReviewFields,
  /**
   * The build dispatcher takes Ready tickets on its own, top of the order first (ADR-0063);
   * default off: Andy turns it on per project.
   */
  autoBuild: z.boolean().default(false),
  /**
   * Build runs may start at all, by hand or by the dispatcher (ADR-0063). Off until Andy turns
   * it on after the live sandbox proof (runbook `agent-runs.md` §9); who and when are recorded.
   */
  buildEnabled: z.boolean().default(false),
  buildEnabledBy: z.string().max(320).nullable().default(null),
  buildEnabledAt: Timestamp.nullable().default(null),
  /** Refine questions the project takes per rolling 24 hours; extras become assumptions (ADR-0075). */
  dailyQuestionCap: z.number().int().min(0).max(50).default(5),
  /**
   * New projects are created with `s-and-m` (ADR-0050). This default only covers documents older
   * than the field, such as project AI, which stays `none` until M2: Self-hosting.
   */
  autoMerge: AutoMerge.default("none"),
  /**
   * ADR-0124: replaces `autoMerge`. Null (projects stored before it) reads through the ADR's
   * mapping (`effectiveMergeMode`); new projects start at `all-clean` (Autopilot, ADR-0277).
   */
  mergeMode: MergeMode.nullable().default(null),
  ...projectDispatchFields,
  ...projectNotifyFields,
  ...projectRefineChatFields,
  ...projectOnboardingFields,
  /** When each product and architecture section was last confirmed (AI-738, ADR-0272). */
  ...projectSectionFields,
  /** The plan change drafted from pending section edits (AI-774, ADR-0311). */
  ...projectPlanChangeFields,
  /** Ask for changes: the conversation and its proposed edits (AI-742, ADR-0318). */
  ...projectSectionChatFields,
  /** Who does a ticket's work when it has no pick of its own (ADR-0082). */
  defaultWorker: Worker.default("agent"),
  // `executor` (ADR-0089, removed by AI-767): stored projects may still carry it; reads drop it.
  /** Release environments (AI-160); projects stored before it read as `prod-only`, unrewritten. */
  environments: EnvironmentPolicy.default("prod-only"),
  /** How it ships (AI-387); projects stored before it read as `none`, unrewritten. */
  deployKind: DeployKind.default("none"),
  /** What agent tasks and the executor run as the project's checks (AI-670, ADR-0240). */
  ...projectCheckCommandFields,
  /**
   * The project's own spend caps (AI-249: M10.8); each can only lower the global cap, and a
   * missing field takes the global value. Projects stored before it read as `{}`, unrewritten.
   */
  spendCaps: ProjectSpendCaps.default({}),
  /**
   * When the project's logo last changed (AI-393), null while it shows its default mark. The file
   * itself lives in its own store; this stamp tells readers when to fetch it again.
   */
  logoUpdatedAt: Timestamp.nullable().default(null),
});
export type Project = z.infer<typeof Project>;

export const TicketOverrides = z.object({
  assignee: z.union([z.literal("me"), z.literal("agent"), HarnessKey]).optional(),
  tier: TierKey.optional(),
  modelPin: Route.optional(),
  autonomy: AutonomyLevel.optional(),
  targetEnv: z.enum(["dev", "prod"]).optional(),
  // `executor` (ADR-0089, removed by AI-767): stored tickets may still carry it; reads drop it.
  /** A stricter merge mode than the project's (ADR-0124); never a looser one. */
  mergeMode: MergeMode.optional(),
});
export type TicketOverrides = z.infer<typeof TicketOverrides>;

/** Overrides as a caller sends them: `epic` is refused, not read as Manual (AI-769). */
export const TicketOverridesInput = TicketOverrides.extend({
  mergeMode: MergeModeChoice.optional(),
});

export const DorStatus = z.enum(["not_met", "met"]);
export type DorStatus = z.infer<typeof DorStatus>;

/** e.g. "AI-42": project key + per-project number. */
export const TicketKey = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/);
export type TicketKey = z.infer<typeof TicketKey>;

/** Caps on the scope lists (ADR-0028): refine drafts them, so they are untrusted agent text. */
export const SCOPE_LIMITS = { maxItems: 20, item: 300 } as const;
export const ScopeList = z
  .array(z.string().trim().min(1).max(SCOPE_LIMITS.item))
  .max(SCOPE_LIMITS.maxItems);

const REFINE_REASON_MAX = 300;

/** Longest stored reason a failed agent task leaves on its ticket (ADR-0177). */
export const NEEDS_YOU_REASON_MAX = 300;

/** Longest evidence quote a failure cause keeps (AI-653). */
export const FAILURE_EVIDENCE_MAX = 200;

/**
 * Why an agent task failed, by fixed rules over its executor's reason, status and checks (AI-653,
 * ADR-0236). `executor_limit`: the executor refused its change (patch cap, protected path, publish
 * refused). `sandbox_blocked`: the sandbox denied a host, path or permission it needed.
 * `setup_failed`: the executor failed before the agent ran (context, credential, packages).
 * `checks_failed`: the project's checks fail on its code. `turn_limit`: it used all its turns.
 * `timeout`: it passed its deadline. `quota`: a usage, rate or budget limit stopped it.
 * `result_rejected`: the control plane rejected its result. `runner_lost`: history only, a local
 * runner went away (the local runner was removed, ADR-0376; old failures still read). `unknown`:
 * no rule matched.
 */
export const FailureCause = z.enum([
  "executor_limit",
  "sandbox_blocked",
  "setup_failed",
  "checks_failed",
  "turn_limit",
  "timeout",
  "quota",
  "result_rejected",
  "runner_lost",
  "unknown",
]);
export type FailureCause = z.infer<typeof FailureCause>;

/**
 * A failed task's cause and the one line that shows it (AI-653). `evidence` quotes the task's
 * or executor's own words: untrusted text, plain text only. `platform`: the platform, not the
 * ticket, is at fault, so starting the task again won't help.
 */
export const RunFailure = z.object({
  cause: FailureCause,
  evidence: z.string().max(FAILURE_EVIDENCE_MAX),
  platform: z.boolean(),
  /**
   * The blocker the task reported that decided the cause (AI-669, ADR-0241); absent when a text
   * pattern or the executor's own reason decided it, and on failures stored before it.
   */
  blocker: RunBlocker.nullish(),
});
export type RunFailure = z.infer<typeof RunFailure>;

/**
 * Why a ticket waits on Andy after an agent task failed for good (ADR-0177), stored beside
 * `needsAttention` so the ticket page, the inbox and MCP say the same thing without reading the
 * timeline. `reason` is the task's own words: untrusted text, shown as plain text only.
 */
export const RunNeedsYouReason = z.object({
  /**
   * `task_failed`: the task ran and failed (or its result was rejected). `platform_failed`: the
   * executor failed before the agent ran (sandbox check, setup, credential), so starting it again
   * won't help. `task_lost`: history only, a local task's runner went away (the local runner was
   * removed, ADR-0376; old reasons still read).
   */
  kind: z.enum(["task_failed", "platform_failed", "task_lost"]),
  step: RunStep,
  runId: Id,
  reason: z.string().max(NEEDS_YOU_REASON_MAX),
  /** The task's log at its executor, when it has one. */
  logUrl: z.url().nullable(),
  at: Timestamp,
  /** Why it failed (AI-653); absent on reasons stored before it. */
  failure: RunFailure.nullish(),
});
export type RunNeedsYouReason = z.infer<typeof RunNeedsYouReason>;

/** Longest stored note a system flag leaves on its ticket (ADR-0189). */
export const NEEDS_YOU_NOTE_MAX = 600;

/**
 * What made the system flag a ticket (ADR-0189), other than a failed agent task. Every system or
 * agent flag names one, so Andy is never flagged without a why and a next step. The words for
 * each live in `CAUSE_ADVICE` (packages/domain/src/needs-you-reason.ts).
 */
export const NeedsYouCause = z.enum([
  /** Open questions (asked, promoted or held gaps): the questions are the ask. */
  "questions",
  /** History only: ticket plans were removed (AI-769); old flags still read. */
  "plan_review",
  /** Refine ended with nothing to ask, but the Definition of Ready still misses fields. */
  "not_ready",
  /** 2 hours in Verifying. */
  "verifying_stuck",
  /** AI-879: its PR head had every preview check it may get (`PREVIEW_CHECKS_PER_HEAD`). */
  "preview_check_cap",
  /** 2 hours in Verifying after a hand move in, so no verify task watches it. */
  "verifying_moved_by_hand",
  /** An hour in Ready for review with no open PR, so no merge will move it on (AI-1012). */
  "review_no_pr",
  /** The verify task failed it, or its fix couldn't be queued. */
  "verify_failed",
  /** Verify tasks ended without a verdict too often. */
  "verify_cap",
  /** The deploy of its merge failed. */
  "deploy_failed",
  /** Refine gave up (or couldn't start, see `start_failed`). */
  "refine_cap",
  /** Build or plan tasks gave up. */
  "build_cap",
  /** A task couldn't start: `SystemNeedsYouReason.start` says what refused it (AI-868). */
  "start_failed",
  /** CI fix tasks used up on its PR. */
  "fix_cap",
  /** Sync tasks used up on its PR for the day. */
  "sync_cap",
  /** An update from main stopped on its PR: a conflict it couldn't resolve, or checks failed after the merge (AI-715). */
  "sync_stopped",
  /** Its PR was closed unmerged. */
  "pr_closed",
  /** A required check never reported on its PR's head while every other check finished (AI-994). */
  "required_check_missing",
  /** The PR is one only Andy merges (kept or protected paths). */
  "merge_hold",
  /** A merge (queue, auto-merge, epic bookkeeping) failed or was held. */
  "merge_failed",
  /** History only: ticket plans were removed (AI-769); old flags still read. */
  "plan_rejected",
  /** The epic's stage couldn't follow its tickets. */
  "epic_sync",
  /** History only: night launches were removed (AI-769); old flags still read. */
  "night_skipped",
  /** History only: night launches were removed (AI-769); old flags still read. */
  "night_report",
  /** A ticket the system made for Andy: its description holds the steps. */
  "todo",
  /** A red main's fix task couldn't start (cap, builds off) (AI-615). */
  "main_red_fix",
  /** A platform fix task couldn't start (cap, builds off) (AI-654). */
  "platform_fix",
  /** Its platform fix is Done but its build couldn't start again (AI-654). */
  "platform_restart",
  /** A failed deploy on main filed this fix and its task couldn't start (cap, builds off) (AI-726). */
  "deploy_fix",
  /** A PR no ticket owns (a bot's, the App's, a session's) has waited over a day (AI-730). */
  "pr_unowned",
  /** A bot's red PR filed this fix and its task couldn't start (cap, builds off) (AI-730). */
  "bot_pr_fix",
  /** Tickets block each other in a `blockedBy` cycle, so none of them can start (AI-848). */
  "blocker_cycle",
  /** Its PR stalled and no automatic step can move it (AI-988): an agent PR, or the caps are spent. */
  "stalled",
  /** A weekly eval run on main scored worse than the run before it (AI-1163). */
  "eval_regressed",
]);
export type NeedsYouCause = z.infer<typeof NeedsYouCause>;

/**
 * What refused a task's start (AI-868, ADR-0355): `routing`: no route of the project's model
 * settings is usable; `model_pin`: the ticket's model pin is one of the unusable routes; `cap`: a
 * cap on agent tasks or spend (a full slot, the spend cap, the quota reserve, the API limit);
 * `builds_off`: the project's builds are turned off; `dispatch`: the executor refused the agent
 * task.
 */
export const StartRefusal = z.enum(["routing", "model_pin", "cap", "builds_off", "dispatch"]);
export type StartRefusal = z.infer<typeof StartRefusal>;

/** A `start_failed` flag's refusal and the task it was for (AI-868). */
export const StartFailure = z.object({
  refusedBy: StartRefusal,
  step: z.enum(["refine", "build"]),
});
export type StartFailure = z.infer<typeof StartFailure>;

/**
 * Why the system flagged a ticket (ADR-0189): the cause and the note it wrote on the timeline,
 * which says what to do. System-written, but it can quote names from outside (check names, PR
 * numbers): plain text only.
 */
export const SystemNeedsYouReason = z.object({
  kind: z.literal("system"),
  cause: NeedsYouCause,
  note: z.string().min(1).max(NEEDS_YOU_NOTE_MAX),
  at: Timestamp,
  /** The agent task the flag is about, when there is one (AI-542): linked by its step, never shown as an id. */
  run: z.object({ id: Id, step: RunStep }).optional(),
  /**
   * `start_failed` only (AI-868): what refused the start, so the action and Autopilot's retry
   * match it. Absent on flags stored before it (the note decides: dispatch or routing).
   */
  start: StartFailure.optional(),
  /**
   * `start_failed` only (AI-868): set on every flag written since `start` exists. With it and no
   * `start`, the refusal was none of the five (no repo, the ticket changed): Autopilot never
   * starts it again. Without it, the flag predates the field and its note decides.
   */
  startRecorded: z.literal(true).optional(),
  /**
   * `start_failed` only (AI-660): the code of the error that refused the start (`dor_not_met`,
   * `paused`, …). It picks the action when the refusal was none of the five.
   */
  startCode: z.string().max(40).optional(),
});
export type SystemNeedsYouReason = z.infer<typeof SystemNeedsYouReason>;

/** A failed task's reason (ADR-0177) or a system flag's (ADR-0189). */
export const NeedsYouReason = z.discriminatedUnion("kind", [
  RunNeedsYouReason,
  SystemNeedsYouReason,
]);
export type NeedsYouReason = z.infer<typeof NeedsYouReason>;
/** Longest epic outcome: one line the roadmap shows (ADR-0108). */
export const EPIC_OUTCOME_MAX = 300;
/** An epic's outcome: what is true when it is done. Only epics have one (domain rule). */
export const EpicOutcome = z.string().trim().min(1).max(EPIC_OUTCOME_MAX);

/**
 * `assumed`: refine's default stands. `promoted`: Andy turned it into a question. `answered`: he
 * answered it and that gap waits for a re-refine. `settled`: the re-refine ran (ADR-0075).
 * `accepted`: Andy let a held gap stand as an assumption (AI-75, ADR-0087).
 */
export const AssumptionStatus = z.enum(["assumed", "promoted", "answered", "settled", "accepted"]);
export type AssumptionStatus = z.infer<typeof AssumptionStatus>;

/** A gap refine decided by itself, visible and reversible (ADR-0075). Untrusted agent text. */
export const Assumption = z.object({
  /** `<runId>-a<n>`: writing the same run's assumptions twice hits the same ids. */
  id: Id,
  /** What refine assumed. */
  text: z.string().min(1),
  /** The decision behind it, phrased as the question it becomes if promoted. */
  question: z.string().min(1),
  options: z.array(z.string()).default([]),
  cost: GapCost,
  confidence: GapConfidence,
  /** Set when a cap turned what should have been a question into this assumption. */
  demotedBy: z.enum(["ticket_cap", "daily_cap"]).nullable().default(null),
  runId: Id,
  status: AssumptionStatus.default("assumed"),
  questionId: Id.nullable().default(null),
  answeredAt: Timestamp.nullable().default(null),
  /** The re-refine run that covered this gap. */
  settledBy: Id.nullable().default(null),
  createdAt: Timestamp,
  ...questionFormatFields,
});
export type Assumption = z.infer<typeof Assumption>;

/**
 * Caps on `Ticket.postDeployCriteria` (ADR-0028). `acceptanceCriteria` has none, so these are wide
 * enough for any real ticket; a criterion longer than the item cap can't be ticked
 * (`canTickPostDeploy`). The post-deploy check itself reads at most 20, cut to 500 characters.
 */
export const POST_DEPLOY_CRITERIA_MAX = 100;
export const POST_DEPLOY_CRITERION_MAX = 2000;

/** Whether a criterion fits `postDeployCriteria`'s item cap, so it can be ticked (ADR-0270). */
export const canTickPostDeploy = (criterion: string): boolean =>
  criterion.length >= 1 && criterion.length <= POST_DEPLOY_CRITERION_MAX;

/** The marked criteria that are still on the ticket, in its order (ADR-0270); empty when none or unjudged. */
export function postDeployCriteriaOf(
  t: Pick<Ticket, "acceptanceCriteria" | "postDeployCriteria">,
): string[] {
  const marked = new Set(t.postDeployCriteria ?? []);
  return t.acceptanceCriteria.filter((c) => marked.has(c));
}

export const TicketVerification = z.enum(["verified", "not_verified"]);
export type TicketVerification = z.infer<typeof TicketVerification>;

/** The control plane is the system of record for tickets (ADR-0016). */
/** The starts a ticket may wait on (`queuedStep`, AI-899, AI-857, AI-879). */
export const QueuedStep = z.enum(["refine", "build", "integrate", "preview-check"]);
export type QueuedStep = z.infer<typeof QueuedStep>;

export const Ticket = z.object({
  id: Id,
  projectId: Id,
  key: TicketKey,
  /** Empty at capture; refine fills it (ADR-0058). Readiness needs one. */
  type: TicketType.nullable(),
  parentId: Id.nullable(),
  title: z.string().min(1),
  body: z.string(),
  /**
   * The checklist. Features: each in EARS form ("… shall …"); chores: any wording. On an epic
   * it is the "Done when" list (ADR-0108).
   */
  acceptanceCriteria: z.array(z.string()),
  assumptions: z.array(z.string()),
  stage: Stage,
  rank: z.string().min(1),
  size: Size.nullable(),
  /** One-line justification for the size (Definition of Ready, ARCHITECTURE §4.2). */
  sizeReason: z.string().nullable(),
  /** The build model tier is derived from size; `overrides.tier` pins one (ADR-0058). */
  overrides: TicketOverrides,
  /** Blocked on a human (open questions, a flag); a fact about the ticket (ADR-0058). */
  needsAttention: z.boolean(),
  /**
   * Why it waits, when a failed agent task flagged it (ADR-0177); null for every other flag and on
   * older documents. A write of `needsAttention` without it clears it, except a person resending the same value (`applyTicketChange`).
   */
  needsYouReason: NeedsYouReason.nullable().default(null),
  dorStatus: DorStatus,
  blockedBy: z.array(Id),
  /**
   * Hidden from the board, the Needs-you inbox and status counts; only Done or Cancelled
   * tickets (AI-15: Cancel and archive tickets). The default keeps older documents readable.
   */
  archived: z.boolean().default(false),
  /** What the ticket must not change (ADR-0058). Defaults keep older documents readable. */
  outOfScope: ScopeList.default([]),
  /** Areas or path globs it expects to edit; empty means unknown, not "nothing". */
  touches: ScopeList.default([]),
  /**
   * Place in Up next (ADR-0075); null means Ideas, so older documents read as Ideas. Only a
   * Backlog ticket has one: leaving Backlog clears it.
   */
  upNextRank: z.string().min(1).nullable().default(null),
  /** When it last entered Up next; each entry runs refine once. */
  upNextAt: Timestamp.nullable().default(null),
  /**
   * A start Andy asked for that waits for a free agent task slot (AI-899, ADR-0298): the step,
   * or null. Dispatch starts it first when a slot frees, by Andy's start rules; starting it, Done
   * and Cancelled clear it. Null on older documents. `integrate` (AI-857, epics only): the
   * integrator's start a cap held; the next scheduler pass tries it again. `preview-check`
   * (AI-879): a preview check a cap, pause or quota held; it starts when a task ends.
   */
  queuedStep: QueuedStep.nullable().default(null),
  /** When that start was queued: the oldest starts first. */
  queuedAt: Timestamp.nullable().default(null),
  /** Refine's one line when it sent the ticket back to Ideas; cleared on the next entry. */
  sentBackReason: z.string().max(REFINE_REASON_MAX).nullable().default(null),
  /** What refine assumed instead of asking (ADR-0075). */
  refineAssumptions: z.array(Assumption).default([]),
  /** Epics only: what is true when it is done, one line (ADR-0108); null on older documents. */
  outcome: EpicOutcome.nullable().default(null),
  /**
   * Top-level epics only (domain rule, ADR-0131): the milestone it belongs to. A child epic and
   * every ticket take their top-level epic's (`milestoneOf`). Null on older documents.
   */
  milestoneId: MilestoneId.nullable().default(null),
  /**
   * Epics only (ADR-0164): with it on, an epic whose tickets are all Done waits in Ready for
   * review ("Waiting for your check") until the owner moves it to Done. Off on older documents.
   */
  needsCheck: z.boolean().default(false),
  /**
   * AI-1151: Andy marked it Urgent. Inside its project, the next free agent task slot goes to an
   * urgent ticket's refine, build or fix before any other ticket's; blockers, file overlaps, caps
   * and quota still apply, and running tasks are never stopped. Only the owner sets it. Off on
   * older documents.
   */
  urgent: z.boolean().default(false),
  /**
   * Epics only (AI-858, ADR-0367): the integrator's last pass or fail verdict and its run. A fail
   * keeps the epic from closing until a later run passes. Absent or null on older documents and
   * every other ticket; only the system writes it.
   */
  e2e: EpicE2e.nullable().optional(),
  /**
   * How it reached Done through the verify task (ADR-0239): `verified` when the task checked a
   * criterion and none failed, `not_verified` when it was deployed but nothing was checked. Null
   * otherwise and on older documents; only the system sets it, and any stage move clears it.
   */
  verification: TicketVerification.nullable().default(null),
  /**
   * AI-879 (ADR-0458): the latest preview deploy of its agent PR and the checks that head had.
   * Only the system writes it; absent or null on older documents and tickets with no preview.
   */
  previewCheck: PreviewCheckRequest.nullable().optional(),
  /**
   * The acceptance criteria a post-deploy check can see on the live app without signing in
   * (ADR-0270), copied word for word; refine judges them, Andy can change them. Null: not judged
   * yet. Only those still in `acceptanceCriteria` count (`postDeployCriteriaOf`). A ticket with
   * none gets the deploy's health check alone and goes to Done, deployed, not verified.
   */
  postDeployCriteria: z
    .array(z.string().min(1).max(POST_DEPLOY_CRITERION_MAX))
    .max(POST_DEPLOY_CRITERIA_MAX)
    .nullable()
    .default(null),
  ...TicketScores,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Ticket = z.infer<typeof Ticket>;

export const TicketEventKind = z.enum([
  "created",
  "comment",
  "stage_changed",
  "fields_changed",
  "question_asked",
  "question_answered",
  "question_withdrawn",
  "question_reopened",
  "run_linked",
  "pr_linked",
]);
export type TicketEventKind = z.infer<typeof TicketEventKind>;

/**
 * Who did it: "user:<uid>" (a signed-in user, by auth uid, AI-19) | "system" | "agent:<runId>".
 * "andy" is the owner's actor before AI-19: still valid, read as the owner.
 */
/**
 * Who did something. `autopilot` (AI-717, ADR-0247) is the project's Autopilot acting on Andy's
 * standing choice; `can` lets it do only `AUTOPILOT_ACTIONS`. Set by code, never by a request.
 */
export const EventActor = z.string().regex(/^(andy|system|autopilot|agent:.+|user:.+)$/);
export type EventActor = z.infer<typeof EventActor>;

/** Append-only ticket history; `actor` is an EventActor. */
export const TicketEvent = z.object({
  id: Id,
  ticketId: Id,
  kind: TicketEventKind,
  actor: EventActor,
  runId: Id.nullable(),
  body: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
  createdAt: Timestamp,
});
export type TicketEvent = z.infer<typeof TicketEvent>;

export const QuestionStatus = z.enum(["open", "answered", "withdrawn"]);
export type QuestionStatus = z.infer<typeof QuestionStatus>;
/** How an answer came in; `autopilot` (AI-1015): Autopilot took the recommended answer. */
export const AnsweredVia = z.enum(["ui", "mcp", "autopilot"]);
export type AnsweredVia = z.infer<typeof AnsweredVia>;

export const Question = z.object({
  id: Id,
  projectId: Id,
  ticketId: Id,
  text: z.string().min(1),
  options: z.array(z.string()),
  suggestedAnswer: z.string().nullable(),
  assumptions: z.array(z.string()),
  urgency: Urgency,
  status: QuestionStatus,
  answer: z.string().nullable(),
  answeredVia: AnsweredVia.nullable(),
  createdAt: Timestamp,
  answeredAt: Timestamp.nullable(),
  /** The agent run that asked it (M1.7: Refinement); null when Andy or the system asked. */
  runId: Id.nullable().default(null),
  /**
   * Refine's rating of what a wrong guess would cost (ADR-0075), kept so Autopilot can tell a
   * question it may answer under the Tolerance (AI-1015). Null: asked before it was kept, or not
   * by refine; Autopilot leaves those to Andy.
   */
  cost: GapCost.nullable().default(null),
  ...questionFormatFields,
});
export type Question = z.infer<typeof Question>;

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
});
export type BuildOutput = z.infer<typeof BuildOutput>;

export const RunStatus = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type RunStatus = z.infer<typeof RunStatus>;

export const RunOutcome = z.enum(["merged_clean", "reworked", "reverted", "failed"]);
export type RunOutcome = z.infer<typeof RunOutcome>;

/** Why the gate would not merge a PR (workflow.md §4.5). Recorded on the Run. */
export const GateReason = z.enum([
  "no_verification_output",
  "protected_path",
  "files_incomplete",
  "checks_incomplete",
  "no_required_checks",
  "checks_failed",
  "checks_pending",
  "draft",
  "not_default_branch",
  // A sync run is queued or running for the PR (AI-72, ADR-0083).
  "sync_pending",
  // A spike's PR changes files outside docs/ (AI-99): a deviation for Andy.
  "spike_outside_docs",
  // AI-994: a required check never reported on the head while every other check finished.
  "required_check_missing",
]);

/**
 * Why the merge verdict (ADR-0124, AI-215) holds a PR for Andy, beyond the gate's own reasons.
 * Every unknown fact is its own reason: missing information never counts as clean.
 */
export const MergeWaitReason = z.enum([
  // The project's mode: not set (nothing merges until Andy picks one) or manual. `mode_epic` is
  // history only: the epic mode was removed (AI-769); verdicts stored before still read.
  "mode_not_set",
  "mode_manual",
  "mode_epic",
  // The gate's reasons (checks, vetoes, draft, branch) aren't all clear.
  "gate_not_clean",
  // A kept-kind path (every mode) or, in low-risk, a high-risk path.
  "kept_path",
  "high_risk_path",
  "files_incomplete",
  "labels_unknown",
  "accepted_label",
  // No longer given (AI-607, ADR-0222: a PR need not contain the latest main); kept so stored
  // verdicts still parse.
  "behind_default_branch",
  "up_to_date_unknown",
  // AI-607 (ADR-0222): GitHub reports a conflict with the default branch; the queue syncs it.
  "conflicts_with_default_branch",
  "review_findings_unknown",
  "open_review_findings",
  "not_ready_for_review",
  // A required check failed on the default branch's head (AI-382, ADR-0154): main is red.
  "main_red",
  // The default branch's checks couldn't be read: never counted as green.
  "main_checks_unknown",
  // AI-992 (ADR-0485): a PR no ticket names, outside what merges on its own (ADR-0116: only
  // Dependabot's npm patch and minor class, every commit its author's own). Andy's merge.
  "bot_merge_class",
]);
export type MergeWaitReason = z.infer<typeof MergeWaitReason>;
export type GateReason = z.infer<typeof GateReason>;

/** ADR-0040's run metrics; kept current by the gate and completed when the PR closes. */
export const RunMetrics = z.object({
  /** False once a required non-review check failed; null until the PR closes without one. */
  ciGreenFirstTry: z.boolean().nullable(),
  /** Review checks that failed, as "name@headSha", once each. */
  reviewFailures: z.array(z.string().max(300)).max(50),
  /** `reviewFailures.length` when the PR closed; null before. */
  reviewBlockers: z.number().int().nonnegative().nullable(),
  /** Commits on the PR not made by a bot; null before close or when they couldn't be read. */
  andyCommits: z.number().int().nonnegative().nullable(),
  /** Moves of the ticket from review back to In progress since the run began; null before close. */
  reworks: z.number().int().nonnegative().nullable(),
  /** The run's own cost, copied at close; an estimate on a subscription (`costIsEstimate`). */
  costEstimateUsd: z.number().nonnegative().nullable(),
});
export type RunMetrics = z.infer<typeof RunMetrics>;

/** Caps on run text (ADR-0028). */
export const RUN_PROMPT_MAX = 100_000;
export const RUN_SUMMARY_MAX = 20_000;

export const RunLinks = z.object({
  executorRun: z.url().optional(),
  pullRequest: z.url().optional(),
});

/**
 * Who the run must prove to be when it calls back (§9 agent callback auth), set at dispatch:
 * the repo it runs in, the executor definition it must run (e.g. a CI workflow ref) and the
 * code host's ID for the run.
 */
export const RunExecutor = z.object({
  repo: z.string().min(1),
  ref: z.string().min(1),
  externalId: z.string().min(1),
});
export type RunExecutor = z.infer<typeof RunExecutor>;

export const Run = z.object({
  id: Id,
  projectId: Id,
  ticketId: Id.nullable(),
  step: RunStep,
  route: Route,
  tier: TierKey.nullable(),
  status: RunStatus,
  startedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  costIsEstimate: z.boolean(),
  quotaSnapshot: z.record(z.string(), z.unknown()).nullable(),
  links: RunLinks,
  outcome: RunOutcome.nullable(),
  wouldAutoMerge: z.boolean().nullable(),
  // Added in M1.6a: Claude Code executor (defaults keep older documents readable).
  createdAt: Timestamp.nullable().default(null),
  /** When the run must have reported by; the watchdog (M1.6b) checks it then. */
  deadline: Timestamp.nullable().default(null),
  /** The instructions the run gets (ticket snapshot inside; untrusted text). */
  prompt: z.string().max(RUN_PROMPT_MAX).nullable().default(null),
  maxTurns: z.number().int().positive().nullable().default(null),
  /** The agent's report, capped. Untrusted text. */
  summary: z.string().max(RUN_SUMMARY_MAX).nullable().default(null),
  /** Why the run failed to start or finish, for Andy. */
  error: z.string().max(2000).nullable().default(null),
  /** A failed run's cause and evidence line (AI-653); null otherwise and on older runs. */
  failure: RunFailure.nullable().default(null),
  /**
   * The blockers the task's result listed (AI-669, ADR-0241), whatever its status; empty when
   * none and on older runs. Untrusted agent text, plain text only.
   */
  blockers: z.array(RunBlocker).max(BLOCKER_LIMITS.max).default([]),
  /**
   * A chat turn that ended on its output cap (`max_tokens`, AI-676): true or false for chat
   * turns that finished; null for other steps and older turns.
   */
  stoppedAtCap: z.boolean().nullable().default(null),
  executor: RunExecutor.nullable().default(null),
  // Added in M1.6b: Claude Code executor: watchdog + retry.
  /** 1 for a run Andy started; 2 for its automatic retry (at most one, ADR-0028). */
  attempt: z.number().int().positive().default(1),
  /** The run this one retries; null for a first attempt. */
  retryOf: Id.nullable().default(null),
  // Added in M1.8a: Build run (ADR-0063).
  /** A build run's plan, from its checked result. Untrusted agent text. */
  plan: BuildPlan.nullable().default(null),
  /** The branch a build run pushed (kept after a failure, for Andy to inspect). */
  branch: z.string().max(200).nullable().default(null),
  /** Tooling or dependency files the build's change touches, flagged on its PR (ADR-0063). */
  toolingFiles: z.array(z.string().max(300)).max(50).default([]),
  /**
   * AI-386: packages a build stopped for, needing them installed; the ticket is flagged
   * Needs-you with them (AI-769: no plan step names them any more).
   */
  neededPackages: z.array(PackageName).max(PACKAGE_LIMITS.maxPackages).default([]),
  /** When the run's one repo token was issued to its publish job; null until then. */
  pushGrantedAt: Timestamp.nullable().default(null),
  // Added in M1.8b: Gate and auto-merge.
  /** A build's own checks, from its result; the gate vetoes when empty or without output. */
  verification: z.array(BuildCheck).max(BUILD_LIMITS.maxChecks).default([]),
  /** Empty when `wouldAutoMerge` is true or the gate hasn't run. */
  gateReasons: z.array(GateReason).max(GateReason.options.length).default([]),
  /** Changed paths the gate found protected, capped. */
  protectedFiles: z.array(z.string().max(300)).max(50).default([]),
  /** A spike's changed paths outside `docs/` (AI-99), capped; empty for other types. */
  outsideDocs: z.array(z.string().max(300)).max(50).default([]),
  /** When the gate flagged the ticket for a protected path or missing output; flags once. */
  gateFlaggedAt: Timestamp.nullable().default(null),
  /** AI-854: the last touches check of the PR's changed files; null before the first one. */
  touchesCheck: z.enum(["ok", "outside", "unavailable"]).nullable().default(null),
  /** Changed paths outside the run's touches, capped. Never holds the merge. */
  touchesOutside: z.array(z.string().max(300)).max(50).default([]),
  /** The head commit of the last merge attempt, set before the call: one attempt per head. */
  mergeAttemptedSha: z.string().max(64).nullable().default(null),
  /** Why the merge call failed. */
  mergeError: z.string().max(2000).nullable().default(null),
  // Added in AI-215: Merge modes (ADR-0124): the mode the gate applied and its verdict.
  mergeMode: MergeMode.nullable().default(null),
  mergeVerdict: z.enum(["merge", "wait"]).nullable().default(null),
  verdictReasons: z.array(MergeWaitReason).max(MergeWaitReason.options.length).default([]),
  metrics: RunMetrics.nullable().default(null),
  ...RunCostFields,
  ...runInFlightFields,
  ...runSyncFields,
  ...runFixFields,
  ...runIdeaFields,
  ...runRouteFields,
  ...runVerifyFields,
  ...runPreviewCheckFields,
  ...runFetchHostFields,
  ...runMilestoneFields,
  ...runEvalFields,
  ...runImproveFields,
});
export type Run = z.infer<typeof Run>;

export const BillingType = z.enum(["subscription", "pay_per_use"]);
export type BillingType = z.infer<typeof BillingType>;

export const Provider = z.object({
  key: ProviderKey,
  billingType: BillingType,
  credentialSecretRef: z.string().min(1),
  quotaSource: z.string().nullable(),
  reservePct: z.number().min(0).max(100),
  warnPct: z.number().min(0).max(100),
  pausePct: z.number().min(0).max(100),
  dailyCapUsd: z.number().nonnegative().nullable(),
  monthlyCapUsd: z.number().nonnegative().nullable(),
  enabled: z.boolean(),
});
export type Provider = z.infer<typeof Provider>;

export const Harness = z.object({
  key: HarnessKey,
  runtime: z.enum(["actions", "api", "in-process"]),
  compatibleProviders: z.array(ProviderKey),
  capabilities: z.array(z.enum(["agentic", "skills", "subagents"])),
});
export type Harness = z.infer<typeof Harness>;

export const Model = z.object({
  id: z.string().min(1),
  provider: ProviderKey,
  priceInPerMTokUsd: z.number().nonnegative().nullable(),
  priceOutPerMTokUsd: z.number().nonnegative().nullable(),
  contextTokens: z.number().int().positive().nullable(),
  lastScoutedAt: Timestamp.nullable(),
});
export type Model = z.infer<typeof Model>;

export const Tier = z.object({
  key: TierKey,
  routes: z.array(Route).min(1),
});
export type Tier = z.infer<typeof Tier>;

export const Policy = z.object({
  id: Id,
  scope: PolicyScope,
  scopeId: Id.nullable(),
  /** Partial settings; resolved by override precedence ticket → epic → project → global. */
  settings: z.record(z.string(), z.unknown()),
});
export type Policy = z.infer<typeof Policy>;

export const QuotaWindow = z.enum(["5h", "weekly"]);
export type QuotaWindow = z.infer<typeof QuotaWindow>;

/** Who cleared a quota reading, and when (AI-74). `by` is the signed-in email. */
export const QuotaDiscard = z.object({ by: z.string().min(1).max(320), at: Timestamp });
export type QuotaDiscard = z.infer<typeof QuotaDiscard>;

export const QuotaReading = z.object({
  provider: ProviderKey,
  window: QuotaWindow,
  usedPct: z.number().min(0).max(100),
  resetsAt: Timestamp.nullable(),
  source: z.string().min(1),
  takenAt: Timestamp,
  confidence: z.enum(["high", "low"]),
  /**
   * Set when Andy cleared this reading because it held dispatch at the reserve (AI-74): dispatch
   * and the gauge then treat the window as unknown until the next reading replaces it.
   */
  discarded: QuotaDiscard.optional(),
});
export type QuotaReading = z.infer<typeof QuotaReading>;

/**
 * One cleared reading, kept after the next reading replaces it (AI-74): the history of quota
 * idles Andy cleared. Id: provider, window and the cleared reading's `takenAt`, so a reading is
 * cleared at most once.
 */
export const QuotaClear = z.object({
  id: z.string().min(1),
  provider: ProviderKey,
  window: QuotaWindow,
  usedPct: z.number().min(0).max(100),
  readingTakenAt: Timestamp,
  by: z.string().min(1).max(320),
  at: Timestamp,
});
export type QuotaClear = z.infer<typeof QuotaClear>;

/** What a clear did: the readings it discarded. */
export const QuotaClearResult = z.object({
  cleared: z.array(QuotaClear).min(1),
});
export type QuotaClearResult = z.infer<typeof QuotaClearResult>;

// Far enough for any real reset, and small enough that new Date() stays valid.
const EpochSeconds = z.number().int().positive().max(4_102_444_800);
// A fraction of the window. Above 1 is legitimate: usage can run past a window's cap.
const Utilization = z.number().min(0).max(100);
const WindowUsage = z.object({ utilization: Utilization, resetsAt: EpochSeconds });

/** Rate-limit data a run reports: the agent's last rate-limit event, in the harness's own names. */
export const RateLimitReport = z.object({
  unifiedWindows: z
    .object({ five_hour: WindowUsage.optional(), seven_day: WindowUsage.optional() })
    .optional(),
  rateLimitType: z.string().optional(),
  utilization: Utilization.optional(),
  resetsAt: EpochSeconds.optional(),
});
export type RateLimitReport = z.infer<typeof RateLimitReport>;

/** fresh: usable. stale: past its window's reset or too old. unknown: never read. */
export const QuotaFreshness = z.enum(["fresh", "stale", "unknown"]);
export type QuotaFreshness = z.infer<typeof QuotaFreshness>;

export const QuotaLevel = z.enum(["ok", "unknown", "warn", "pause"]);
export type QuotaLevel = z.infer<typeof QuotaLevel>;

/** One window as the UI sees it. `usedPct` is null unless fresh: never assume headroom. */
export const QuotaWindowStatus = z.object({
  window: QuotaWindow,
  freshness: QuotaFreshness,
  level: QuotaLevel,
  usedPct: z.number().min(0).max(100).nullable(),
  resetsAt: Timestamp.nullable(),
  takenAt: Timestamp.nullable(),
  source: z.string().nullable(),
});
export type QuotaWindowStatus = z.infer<typeof QuotaWindowStatus>;

export const QuotaStatus = z.object({
  provider: ProviderKey,
  warnPct: z.number().min(0).max(100),
  pausePct: z.number().min(0).max(100),
  /** The worst window: pause, then warn, then unknown, then ok. */
  level: QuotaLevel,
  windows: z.array(QuotaWindowStatus),
});
export type QuotaStatus = z.infer<typeof QuotaStatus>;

/**
 * `accepted` (ADR-0097): Andy agreed to a proposal; applying it is separate (`applied`).
 * `routed` (AI-567, ADR-0214): filed as a platform-feedback ticket instead (`platformTicket`).
 * `for_improve` (AI-1118, ADR-0514): a repeated problem waiting for the project's next Improve
 * run; `given_to_improve`: a run took it (`decidedBy` names the run).
 */
export const ConfigChangeStatus = z.enum([
  "pending",
  "accepted",
  "applied",
  "reverted",
  "rejected",
  "routed",
  "for_improve",
  "given_to_improve",
]);
export type ConfigChangeStatus = z.infer<typeof ConfigChangeStatus>;

export const ConfigChange = z.object({
  id: Id,
  entity: z.string().min(1),
  entityId: z.string().min(1),
  diff: z.record(z.string(), z.unknown()),
  actor: Actor,
  reason: z.string(),
  status: ConfigChangeStatus,
  createdAt: Timestamp,
  appliedAt: Timestamp.nullable(),
  ...configChangeProposalFields,
});
export type ConfigChange = z.infer<typeof ConfigChange>;

/**
 * What Andy's decision on pending config changes did (AI-540): the decided changes and, for an
 * accept, the one PR the App opened adding their text to the file (null when every rule was
 * already there, and for a reject).
 */
export const ConfigDecisionResult = z.object({
  changes: z.array(ConfigChange),
  pullRequest: ConfigChange.shape.pullRequest,
  /**
   * Ids that stayed pending because marking them failed after the PR opened (decided meanwhile,
   * a store error); they are in the PR, so wait for it before accepting them again.
   */
  failed: z.array(z.string()).default([]),
  /**
   * AI-897: the accept was recorded and its PR opens in the background; `changes` are still
   * pending with `prOpening` set, and `pullRequest` is null until then.
   */
  queued: z.boolean().optional(),
});
export type ConfigDecisionResult = z.infer<typeof ConfigDecisionResult>;

export const Release = z.object({
  id: Id,
  projectId: Id,
  imageDigest: z.string().min(1),
  ticketIds: z.array(Id),
  notes: z.string(),
  status: z.enum([
    "pending",
    "deployed_dev",
    "awaiting_approval",
    "deployed_prod",
    "rolled_back",
    "failed",
  ]),
});
export type Release = z.infer<typeof Release>;

// ── Code host (ARCHITECTURE §6 `CodeHost`) ─────────────────────────────────────
// Repos, pull requests, checks and workflow runs as the domain sees them. Adapters map the
// vendor's webhook payloads onto these; raw payloads are never stored.

/** "owner/name", the code host's full repo name. Compare case-insensitively. */
export const RepoName = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/);
export type RepoName = z.infer<typeof RepoName>;

export const Repo = z.object({
  /** Canonical spelling from the code host. */
  fullName: RepoName,
  defaultBranch: z.string().min(1),
  private: z.boolean(),
  url: z.url(),
});
export type Repo = z.infer<typeof Repo>;

export const PullRequestState = z.enum(["open", "closed", "merged"]);
export type PullRequestState = z.infer<typeof PullRequestState>;

export const PullRequest = z.object({
  number: z.number().int().positive(),
  state: PullRequestState,
  draft: z.boolean(),
  /** Untrusted text; capped by the adapter. */
  title: z.string().max(256),
  /**
   * Untrusted text: the description's first line only (it may carry a ticket key), capped. Leading
   * HTML comments and a "_Requested by …_" line are skipped (`descriptionFirstLine`, AI-450).
   */
  bodyFirstLine: z.string().max(256).default(""),
  /** Opened from another repo (anyone can do that on a public repo); never moves a ticket. */
  fromFork: z.boolean().default(false),
  /** Targets the repo's default branch; only such a merge completes a ticket (ADR-0056). */
  intoDefaultBranch: z.boolean().default(false),
  headRef: z.string().min(1),
  headSha: z.string().min(1),
  baseRef: z.string().min(1),
  /** The base branch's commit the PR was last compared with (AI-944: an eval case's base); absent when unknown. */
  baseSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  url: z.url(),
  /** The commit a merge made on the base branch (AI-188); absent or null when not merged or unknown. */
  mergeSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  /** Label names (AI-215, capped); absent when not read, which the merge verdict treats as unknown. */
  labels: z.array(z.string().max(100)).max(100).nullable().optional(),
  /** Files and lines the PR changes (AI-548: the merge card); absent or null when not read. */
  size: z
    .object({
      files: z.number().int().nonnegative(),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  /**
   * AI-607 (ADR-0222): GitHub reports a merge conflict with the base branch (`mergeable_state`
   * `dirty`). False: no conflict; absent or null: not read, or GitHub hasn't computed it yet.
   */
  conflicts: z.boolean().nullable().optional(),
});
export type PullRequest = z.infer<typeof PullRequest>;

/** Where a file proposal's extra files may go (AI-412, AI-494). */
const EXTRA_FILE_PATHS: readonly RegExp[] = [
  /^docs\/product\/[A-Za-z0-9_-]+\.md$/,
  /^docs\/architecture\/overview\.md$/,
  /^docs\/architecture\/adr\/\d{4}-[a-z0-9-]+\.md$/,
  /^AGENTS\.md$/,
];

/**
 * One file proposed as a pull request (AI-107): committed on a new branch cut from the default
 * branch, then opened into it. `content` is untrusted text; nothing reads it as instructions.
 */
export const FileProposal = z.object({
  branch: z.string().regex(/^[a-z][a-z0-9-]{0,30}\/[a-z0-9-]{1,60}$/),
  path: z
    .string()
    .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
    .max(200)
    // Only plain relative segments: no `.` or `..` (the pattern already refuses a leading or
    // doubled `/`, backslashes and `%`, so nothing can be encoded or normalised around the
    // guard below).
    .refine((p) => p.split("/").every((seg) => seg !== "." && seg !== ".."), {
      message: "a proposal path can't have . or .. segments",
    })
    // Never workflows or agent settings, whoever calls it (defense in depth).
    .refine((p) => !/^\.(github|claude)(\/|$)/i.test(p), {
      message: "a proposal can't write under .github/ or .claude/",
    }),
  content: z.string().max(100_000),
  message: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  body: z.string().max(2000),
  /**
   * More files in the same PR (AI-412: the brief's research summary), each its own commit on
   * the branch; same path rules as `path`. Absent or empty: one file.
   */
  extraFiles: z
    .array(
      z.object({
        path: z
          .string()
          .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
          .max(200)
          .refine((p) => p.split("/").every((seg) => seg !== "." && seg !== ".."))
          .refine((p) => !/^\.(github|claude)(\/|$)/i.test(p))
          // Product docs (AI-412: the research summary) and the architecture foundation
          // (AI-494: the overview, an ADR, AGENTS.md, whose block is fixed text); nothing that
          // steers CI.
          .refine((p) => EXTRA_FILE_PATHS.some((re) => re.test(p)), {
            message:
              "an extra file must be docs/product/<name>.md, docs/architecture/overview.md, docs/architecture/adr/NNNN-<slug>.md or AGENTS.md",
          }),
        content: z.string().max(100_000),
      }),
    )
    .max(3)
    .optional(),
});
export type FileProposal = z.infer<typeof FileProposal>;

/** A plain relative path: no leading or doubled `/`, backslash, `%`, or `.`/`..` segment. */
const PlainRepoPath = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
  .max(200)
  .refine((p) => p.split("/").every((seg) => seg !== "." && seg !== ".."), {
    message: "a path can't have . or .. segments",
  });

/** At most this many files in one baseline pull request (ADR-0028); 60 since AI-563 put workflows in the registration PR (38 at most then). */
export const MAX_BASELINE_FILES = 60;

/**
 * The only workflow and agent-settings paths a baseline proposal may write (ADR-0202): a workflow
 * file directly under `.github/workflows/` (exact case), and `.claude/settings.json`. Anything else
 * under either folder is refused, whoever calls it.
 */
const BASELINE_WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$/;
const BASELINE_AGENT_SETTINGS = ".claude/settings.json";

/** Whether a baseline proposal may write `p` under the held folders (true outside them). */
export function baselineHeldPathAllowed(p: string): boolean {
  if (/^\.github\/workflows(\/|$)/i.test(p)) return BASELINE_WORKFLOW_PATH.test(p);
  if (/^\.claude(\/|$)/i.test(p)) return p === BASELINE_AGENT_SETTINGS;
  return true;
}

/**
 * The platform files as one pull request from the App (AI-113): its files committed on a new
 * branch cut from the default branch, opened into it, with the report as the description. The
 * files come from the platform's source at its default branch, never from agent text. Both the
 * registration PR (AI-563) and the update PR (ADR-0202) may write top-level workflow files and
 * `.claude/settings.json`, nothing else under those folders.
 */
export const BaselineProposal = z.object({
  branch: z.string().regex(/^baseline\/[a-z0-9-]{1,60}$/),
  files: z
    .array(
      z.object({
        path: PlainRepoPath.refine(baselineHeldPathAllowed, {
          message:
            "a platform files proposal writes only top-level workflow files and .claude/settings.json there",
        }),
        content: z.string().max(100_000),
      }),
    )
    .min(1)
    .max(MAX_BASELINE_FILES),
  message: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  /** GitHub caps a description at 65,536 characters. */
  body: z.string().max(60_000),
});
export type BaselineProposal = z.infer<typeof BaselineProposal>;

/**
 * What the App's installation on a repo has accepted (AI-563): whether it may write workflow
 * files, and the page where the installation's owner reviews and accepts the App's permissions.
 * A permission the App asks for but the owner hasn't accepted yet reads as not granted.
 */
export const AppAccess = z.object({
  workflows: z.boolean(),
  acceptUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), { message: "an https URL" }),
});
export type AppAccess = z.infer<typeof AppAccess>;

/** What a settings read returned: the host's status and its parsed body (AI-113). */
export const RepoSettingRead = z.object({
  status: z.number().int(),
  data: z.unknown(),
});
export type RepoSettingRead = z.infer<typeof RepoSettingRead>;

/**
 * A settings read's path under the repo: plain segments and an optional query, never `..`, a
 * leading `/`, `#` or a scheme, so the read can't leave the repo. Throws otherwise.
 */
export function assertSettingSubpath(subpath: string): void {
  const [path = "", query] = subpath.split("?", 2);
  const pathOk = path === "" || /^[A-Za-z0-9._%-]+(\/[A-Za-z0-9._%-]+)*$/.test(path);
  const segmentsOk = path.split("/").every((seg) => !/^(\.|%2e)+$/i.test(seg));
  const queryOk = query === undefined || /^[A-Za-z0-9_=&-]*$/.test(query);
  if (!pathOk || !segmentsOk || !queryOk || /%2f/i.test(path)) {
    throw new Error(`unsafe settings path: ${JSON.stringify(subpath)}`);
  }
}

/** A settings write's method (AI-429): never a repo or ruleset delete. */
export type RepoSettingMethod = "PUT" | "PATCH" | "POST" | "DELETE";

/**
 * The settings writes the platform files sections make (AI-429, ADR-0173), and nothing else: the repo
 * itself (PATCH), the security toggles (PUT/DELETE), code scanning default setup (PATCH), Actions
 * permissions (PUT), labels (POST, PATCH one), rulesets (POST, PUT one by id), and the `agent`
 * environment with its branch rule (AI-564).
 */
const SETTING_WRITES: [RegExp, RepoSettingMethod[]][] = [
  [/^$/, ["PATCH"]],
  [
    /^(vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting)$/,
    ["PUT", "DELETE"],
  ],
  [/^code-scanning\/default-setup$/, ["PATCH"]],
  [/^actions\/permissions(\/workflow)?$/, ["PUT"]],
  [/^labels$/, ["POST"]],
  [/^labels\/[A-Za-z0-9._%-]+$/, ["PATCH"]],
  [/^rulesets$/, ["POST"]],
  [/^rulesets\/[0-9]{1,12}$/, ["PUT"]],
  // AI-564 (ADR-0216): the `agent` environment, deployment branches by rule only, and its rule.
  [new RegExp(`^environments/${AGENT_TOKEN_ENVIRONMENT}$`), ["PUT"]],
  [new RegExp(`^environments/${AGENT_TOKEN_ENVIRONMENT}/deployment-branch-policies$`), ["POST"]],
];

/** Fields an environment PUT may carry: the branch rule, and protections kept as they were. */
const ENVIRONMENT_FIELDS = new Set([
  "deployment_branch_policy",
  "wait_timer",
  "reviewers",
  "prevent_self_review",
  "can_admins_bypass",
]);

/**
 * The `agent` environment's writes (AI-564): the PUT must restrict deployment branches to custom
 * rules (never every branch, never no rule); its one branch rule is `main`, no pattern.
 */
function assertEnvironmentWrite(subpath: string, body: unknown): void {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error(`settings write needs a body: ${JSON.stringify(subpath)}`);
  }
  const b = body as Record<string, unknown>;
  if (subpath.endsWith("/deployment-branch-policies")) {
    const keys = Object.keys(b).sort().join(",");
    const name = b.name;
    if (keys !== "name,type" || b.type !== "branch" || name !== "main") {
      throw new Error("the agent environment's branch rule is main, a plain branch");
    }
    return;
  }
  const bad = Object.keys(b).filter((k) => !ENVIRONMENT_FIELDS.has(k));
  if (bad.length) throw new Error(`environment write may not set: ${bad.join(", ")}`);
  const typesOk =
    (b.wait_timer === undefined ||
      (Number.isInteger(b.wait_timer) && (b.wait_timer as number) >= 0)) &&
    (b.can_admins_bypass === undefined || typeof b.can_admins_bypass === "boolean") &&
    (b.prevent_self_review === undefined || typeof b.prevent_self_review === "boolean") &&
    (b.reviewers === undefined ||
      (Array.isArray(b.reviewers) &&
        b.reviewers.every(
          (r: unknown) =>
            typeof r === "object" &&
            r !== null &&
            Object.keys(r).sort().join(",") === "id,type" &&
            ["User", "Team"].includes((r as { type?: unknown }).type as string) &&
            Number.isInteger((r as { id?: unknown }).id),
        )));
  if (!typesOk) throw new Error("environment write carries a malformed protection");
  const policy = b.deployment_branch_policy as Record<string, unknown> | undefined;
  if (
    !policy ||
    Object.keys(policy).length !== 2 ||
    policy.protected_branches !== false ||
    policy.custom_branch_policies !== true
  ) {
    throw new Error("the agent environment must allow custom branch rules only");
  }
}

/** Repo fields a settings PATCH may never carry: renaming, moving, archiving or exposing it. */
const FORBIDDEN_REPO_FIELDS = [
  "name",
  "owner",
  "archived",
  "private",
  "visibility",
  "default_branch",
];

/**
 * Throws unless (`method`, `subpath`, `body`) is one of the platform files' settings writes (AI-429).
 * The subpath passes `assertSettingSubpath` first; a query is never allowed on a write.
 */
export function assertSettingWrite(method: string, subpath: string, body: unknown): void {
  assertSettingSubpath(subpath);
  const allowed = SETTING_WRITES.some(
    ([path, methods]) => path.test(subpath) && methods.includes(method as RepoSettingMethod),
  );
  if (!allowed) throw new Error(`settings write not allowed: ${method} ${JSON.stringify(subpath)}`);
  if (subpath.startsWith("environments/")) assertEnvironmentWrite(subpath, body);
  if (subpath === "" && body !== null && typeof body === "object") {
    const bad = FORBIDDEN_REPO_FIELDS.filter((f) => f in body);
    if (bad.length) throw new Error(`settings write may not change: ${bad.join(", ")}`);
  }
}

/**
 * Who opened a PR (AI-730): this control plane's App, another bot (Dependabot), or a person (a
 * Claude session pushes as one).
 */
export const PullRequestAuthorKind = z.enum(["app", "bot", "user"]);
export type PullRequestAuthorKind = z.infer<typeof PullRequestAuthorKind>;

/**
 * One open PR into the default branch from the list endpoint (AI-730), for finding PRs no ticket
 * owns. Its title is never read: everything here but `bodyFirstLine` is the host's own data, and
 * `bodyFirstLine` only ever selects a ticket key.
 */
export const OpenPullRequest = z.object({
  number: z.number().int().positive(),
  url: z.url(),
  draft: z.boolean(),
  /** Opened from another repo (anyone can on a public repo): never acted on. */
  fromFork: z.boolean(),
  headRef: z.string().min(1),
  headSha: z.string().min(1),
  /** Untrusted: the description's first line (`descriptionFirstLine`), for a ticket key only. */
  bodyFirstLine: z.string().max(256),
  /** The author's login as the host gives it, e.g. `dependabot[bot]`. */
  author: z.string().min(1).max(100),
  authorKind: PullRequestAuthorKind,
  createdAt: Timestamp,
});
export type OpenPullRequest = z.infer<typeof OpenPullRequest>;

export const ProposedPullRequest = z.object({
  number: z.number().int().positive(),
  url: z.url(),
  branch: z.string().min(1),
});
export type ProposedPullRequest = z.infer<typeof ProposedPullRequest>;

export const CheckStatus = z.enum(["queued", "in_progress", "completed"]);
export type CheckStatus = z.infer<typeof CheckStatus>;

export const CheckConclusion = z.enum([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "other",
]);
export type CheckConclusion = z.infer<typeof CheckConclusion>;

export const CheckRun = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(256),
  status: CheckStatus,
  conclusion: CheckConclusion.nullable(),
  headSha: z.string().min(1),
  url: z.url(),
  pullRequestNumbers: z.array(z.number().int().positive()),
  /**
   * The branch the checked commit was pushed to (AI-574), so handlers can skip PRs that aren't a
   * build agent's without reading the code host. Null or absent when the host didn't say.
   */
  headBranch: z.string().max(256).nullable().optional(),
});
export type CheckRun = z.infer<typeof CheckRun>;

/** One path a pull request changes; `previousPath` is set for a rename. Untrusted names. */
export const ChangedFile = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).nullable(),
  /** Lines the file adds and removes (AI-825: the PR card's net code lines); absent when not read. */
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

/** A changed file's longest patch the host returns (AI-991); a longer one reads as null. */
export const CHANGED_PATCH_MAX = 64_000;

/**
 * One path a pull request changes, with its patch (AI-991: an unowned PR a newer one replaces).
 * `patch` is null when the host leaves it out (binary, huge) or it is over `CHANGED_PATCH_MAX`.
 * Untrusted text: whoever opened the PR wrote it.
 */
export const ChangedPatch = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).nullable(),
  patch: z.string().max(CHANGED_PATCH_MAX).nullable(),
});
export type ChangedPatch = z.infer<typeof ChangedPatch>;

/** The latest result of one named check on a commit. `sourceId`: the app that reported it. */
export const HeadCheck = z.object({
  name: z.string().min(1).max(256),
  status: CheckStatus,
  conclusion: CheckConclusion.nullable(),
  sourceId: z.string().nullable(),
  /** The host's id of this check run, for reading its log (AI-443); null or absent when unknown. */
  id: z.number().int().positive().nullable().optional(),
  /** The check's page on the code host (AI-548); null or absent when unknown. */
  url: z.url().nullable().optional(),
  /** When it finished (AI-730: how long a bot's PR has been red); null or absent when not done or unknown. */
  completedAt: Timestamp.nullable().optional(),
});
export type HeadCheck = z.infer<typeof HeadCheck>;

/** The one check name the control plane posts (AI-885). */
export const TASK_EVALS_CHECK = "task-evals";

/**
 * A check the control plane posts on a commit (AI-885: the `task-evals` check). In progress with
 * no conclusion, or completed with `success` or `failure`. Each post adds a new run of that name;
 * the code host shows the newest.
 */
export const CommitCheck = z
  .object({
    /**
     * Only `task-evals`: the App may write checks on every installed repo, so a check under
     * another name (a required CI check's, say) could pass a merge gate it doesn't own.
     */
    name: z.literal(TASK_EVALS_CHECK),
    status: z.enum(["in_progress", "completed"]),
    /** AI-945: `neutral` for a run skipped on a person's PR: it passes a required check. */
    conclusion: z.enum(["success", "neutral", "failure"]).nullable(),
    title: z.string().min(1).max(200),
    summary: z.string().max(4000),
    /** The control plane's page for it; https only. */
    detailsUrl: z.url().startsWith("https://").nullable(),
  })
  .refine((c) => (c.status === "completed") === (c.conclusion !== null), {
    message: "a completed check has a conclusion; one in progress has none",
  });
export type CommitCheck = z.infer<typeof CommitCheck>;

/** One note a check left on its run (AI-548: CI's changed-line coverage). Untrusted, capped. */
export const CheckAnnotation = z.object({
  title: z.string().max(256),
  message: z.string().max(1000),
});
export type CheckAnnotation = z.infer<typeof CheckAnnotation>;

/**
 * A check a branch requires; `sourceId` null means any reporter counts. `codeScanning` marks a
 * code scanning tool the branch rules name (AI-1124): its check run, named after the tool, holds
 * a PR only once it is on the head; a repo that never uploads that tool's results isn't stalled.
 */
export const RequiredCheck = z.object({
  name: z.string().min(1).max(256),
  sourceId: z.string().nullable(),
  codeScanning: z.boolean().optional(),
});
export type RequiredCheck = z.infer<typeof RequiredCheck>;

/**
 * A commit on a pull request; `author` is the host login, else the git author name. `verified`
 * (AI-978): the code host checked the commit's signature and linked its author to an account, so
 * `author` is not a free-text name anyone can write; absent means no.
 */
export const PullRequestCommit = z.object({
  sha: z.string().min(1),
  author: z.string().nullable(),
  verified: z.boolean().optional(),
});
export type PullRequestCommit = z.infer<typeof PullRequestCommit>;

/** How `head` relates to `base`: what a compare of `base...head` reports (AI-169: M6.8). */
export const CommitRangeStatus = z.enum(["ahead", "identical", "behind", "diverged"]);
export type CommitRangeStatus = z.infer<typeof CommitRangeStatus>;

/** A commit in a range; `title` is its message's first line, cut to 256 characters. */
export const RangeCommit = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  title: z.string().max(256),
});
export type RangeCommit = z.infer<typeof RangeCommit>;

/** The commits `head` has that `base` lacks, oldest first, capped (ADR-0028). */
export interface CommitRange {
  status: CommitRangeStatus;
  commits: Listing<RangeCommit>;
  /**
   * AI-1163: the paths the range changed (and old paths of renames), when the host lists them;
   * `complete` false past its cap. Absent: unknown, so a caller must treat any path as changed.
   */
  files?: Listing<string>;
}

/** A capped listing. `complete` false means more exist, so a caller must not assume none match. */
export interface Listing<T> {
  items: T[];
  complete: boolean;
}

/** A CI workflow run (GitHub Actions in v1.x); M1.6 correlates these with Runs. */
export const WorkflowRun = z.object({
  id: z.string().min(1),
  name: z.string().max(256),
  /** What started it, e.g. "pull_request", "workflow_dispatch". */
  trigger: z.string().min(1),
  status: CheckStatus,
  conclusion: CheckConclusion.nullable(),
  headBranch: z.string().nullable(),
  headSha: z.string().min(1),
  url: z.url(),
  /**
   * The workflow file, e.g. `.github/workflows/deploy.yml` (AI-726); absent when not known
   * (events recorded before it).
   */
  path: z.string().max(300).optional(),
  /** The run is on the repo's default branch (AI-726); absent when not known. */
  onDefaultBranch: z.boolean().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRun>;

/** A CI workflow run just started on a repo's default branch. */
export const WorkflowDispatch = z.object({
  id: z.string().min(1),
  url: z.url(),
});
export type WorkflowDispatch = z.infer<typeof WorkflowDispatch>;

/** A short-lived token for one repo (contents + pull requests write), e.g. for a CI job. */
export const RepoToken = z.object({
  token: z.string().min(1),
  expiresAt: Timestamp,
  /** Git author name the token acts as, e.g. "andy-intelligence[bot]". */
  actor: z.string().min(1),
});
export type RepoToken = z.infer<typeof RepoToken>;

/**
 * Our App on the code host (ADR-0043): identifiers plus the two secrets. Created once from
 * the UI; the adapter keeps the secrets in a secret store, never next to the identifiers.
 */
export const CodeHostConnection = z.object({
  appId: z.string().regex(/^[0-9]+$/),
  slug: z.string().min(1),
  clientId: z.string().min(1),
  owner: z.string().min(1),
  privateKey: z.string().min(1),
  webhookSecret: z.string().min(1),
  connectedAt: Timestamp,
});
export type CodeHostConnection = z.infer<typeof CodeHostConnection>;

/** The code host's delivery ID; also the record's document ID, so no slashes. */
export const DeliveryId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

const CodeHostEventBase = z.object({
  deliveryId: DeliveryId,
  projectId: Id,
  repo: RepoName,
  /** Vendor action, e.g. "opened", "closed", "completed". */
  action: z.string().max(64),
  receivedAt: Timestamp,
});

/** A push to a branch (AI-72: the default branch moving queues sync runs). */
export const BranchPush = z.object({
  /** The branch name, without `refs/heads/`. */
  branch: z.string().min(1).max(256),
  /** The commit the branch now points at. */
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  /** Whether `branch` is the repo's default branch. */
  defaultBranch: z.boolean(),
});
export type BranchPush = z.infer<typeof BranchPush>;

/** One webhook delivery about a registered repo, normalized. Idempotent by `deliveryId`. */
export const CodeHostEvent = z.discriminatedUnion("kind", [
  CodeHostEventBase.extend({ kind: z.literal("pull_request"), pullRequest: PullRequest }),
  CodeHostEventBase.extend({ kind: z.literal("check_run"), checkRun: CheckRun }),
  CodeHostEventBase.extend({ kind: z.literal("workflow_run"), workflowRun: WorkflowRun }),
  CodeHostEventBase.extend({ kind: z.literal("push"), push: BranchPush }),
]);
export type CodeHostEvent = z.infer<typeof CodeHostEvent>;
