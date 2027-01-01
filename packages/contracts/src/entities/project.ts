import { z } from "zod";
import { DefaultWorker } from "./worker";
import { HarnessKey, Id, Route, TierKey, Timestamp } from "./common";
import { projectAlertFields } from "./alert-tickets";
import { projectDispatchFields } from "./dispatch-caps";
import { projectCheckCommandFields } from "./check-commands";
import { projectAutoPlanFields } from "./auto-plan";
import { projectNotifyFields } from "./notify-email";
import { projectOnboardingFields } from "./onboarding";
import { projectOwnWorkflowFields } from "./own-workflow";
import { projectSectionFields } from "./sections";
import { projectSectionChatFields } from "./section-chat";
import { projectPlanChangeFields } from "./plan-change";
import { projectRefineChatFields } from "./refine-chat";
import { ProjectSpendCaps } from "./spend-caps";
import { projectSystemReviewFields } from "./system-review";
import { MergeMode, MergeModeChoice } from "./merge-mode";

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
 * How a project ships (ADR-0114, AI-387: M6.21): `none` (the default; it does not deploy),
 * `cloud-run`, or `own-workflow` (AI-1515, ADR-0763: a workflow of its own, whose runs are recorded
 * as prod deployments; no promote or rollback). `environments` is read only when it is
 * `cloud-run`. Not a Deployment record's `kind` (deploy, promote or rollback). Not `none` turns on
 * Verifying (ADR-0114) and releases.
 */
export const DeployKind = z.enum(["none", "cloud-run", "own-workflow"]);
export type DeployKind = z.infer<typeof DeployKind>;

/** The kinds a caller may pick: `own-workflow` can't be picked yet (AI-1515 only records it). */
export const DeployKindChoice = DeployKind.exclude(["own-workflow"]);
export type DeployKindChoice = z.infer<typeof DeployKindChoice>;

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
  /** Who does a ticket's work when it has no pick of its own (ADR-0082). */
  defaultWorker: DefaultWorker.default("agent"),
  // `executor` (ADR-0089, removed by AI-767): stored projects may still carry it; reads drop it.
  /** Release environments (AI-160); projects stored before it read as `prod-only`, unrewritten. */
  environments: EnvironmentPolicy.default("prod-only"),
  /** How it ships (AI-387); projects stored before it read as `none`, unrewritten. */
  deployKind: DeployKind.default("none"),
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
  // Feature field fragments (AI-1207): one per line, sorted by name; a new feature adds its own line.
  /** Whose pushes open alert tickets (AI-1347, ADR-0657); AI-1375: null, the default; "off": none. */
  ...projectAlertFields,
  /**
   * Auto-plan (AI-546, ADR-0209): the current approved milestone's epics and their breakdowns
   * are drafted on their own, capped per day; drafts wait for Andy. On for new projects.
   */
  ...projectAutoPlanFields,
  /** What agent tasks and the executor run as the project's checks (AI-670, ADR-0240). */
  ...projectCheckCommandFields,
  ...projectDispatchFields,
  ...projectNotifyFields,
  ...projectOnboardingFields,
  /** The workflow and live URL of an `own-workflow` project (AI-1515, ADR-0763). */
  ...projectOwnWorkflowFields,
  /** The plan change drafted from pending section edits (AI-774, ADR-0311). */
  ...projectPlanChangeFields,
  ...projectRefineChatFields,
  /** Ask for changes: the conversation and its proposed edits (AI-742, ADR-0318). */
  ...projectSectionChatFields,
  /** When each product and architecture section was last confirmed (AI-738, ADR-0272). */
  ...projectSectionFields,
  /**
   * Weekly system reviews (AI-588, ADR-0221): architecture, design and product, each on by default
   * and switched off per project. Stored before AI-588: every type on.
   */
  ...projectSystemReviewFields,
});
export type Project = z.infer<typeof Project>;

export const TicketOverrides = z.object({
  /** `session` (AI-1267): a project session builds it by hand; cleared when its PR merges or it is Done. */
  assignee: z
    .union([z.literal("me"), z.literal("agent"), z.literal("session"), HarnessKey])
    .optional(),
  tier: TierKey.optional(),
  modelPin: Route.optional(),
  autonomy: AutonomyLevel.optional(),
  targetEnv: z.enum(["dev", "prod"]).optional(),
  // `executor` (ADR-0089, removed by AI-767): stored tickets may still carry it; reads drop it.
  /** A stricter merge mode than the project's (ADR-0124); never a looser one. */
  mergeMode: MergeMode.optional(),
});
export type TicketOverrides = z.infer<typeof TicketOverrides>;

/**
 * Overrides as a caller sends them: `epic` is refused, not read as Manual (AI-769).
 * @public Used by the contracts ports through `exports.gen.ts`, which knip doesn't follow.
 */
export const TicketOverridesInput = TicketOverrides.extend({
  mergeMode: MergeModeChoice.optional(),
});
