import type { CriticalBlockersReader } from "../critical-blockers";
import {
  WorkTrackerError,
  type CodeHost,
  type EventActor,
  type MergeQueueStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  type MilestoneReader,
  type NeedsYouBatch,
  type MilestoneService,
  DomainError,
  type DigestReader,
  type DailyDigest,
  type EmailNotifications,
  type ProjectService,
  type QuotaClearer,
  type ArchitectureSeedService,
  type SectionEditService,
  type FirstFillService,
  type SectionService,
  type BriefService,
  type AutoPlan,
  type EpicBreakdownService,
  type PlanChangeService,
  type SystemReviewAlertsReader,
  type ImproveRunsPage,
  type SystemReviewsPage,
  type WeeklyReviewService,
  type ConfigProposals,
  type ChangeRecords,
  type Autopilot,
  type ConfigRevert,
  type RoutingSettings,
  type RunService,
  type TicketService,
  type WorkReader,
  type RoadmapReader,
  type BoardReader,
  type GlobalSpendCaps,
  type ModelCatalogService,
  type WaitingMergesReader,
  type PrWaitReader,
  type InFlightViewReader,
  type DependencyAlertsReader,
  type DependencyBumps,
  type CatchUps,
  type WhatsNewReader,
  type DigestSummaryService,
  type NeedsYouWeekly,
  type ProjectTickets,
  type DashboardReader,
  type DoraReader,
  type ReleaseReader,
  type ReleaseService,
} from "@andy/domain";
import type {
  AdrNumbers,
  CostEstimates,
  MergeHoldReader,
  NewWorkSortService,
  TicketCosts,
} from "@andy/domain";
import type { SetupChecklistReader } from "../setup";
import { gitHubRateLimit } from "../github/rate-limit";
import type { BaselineDriftService } from "../github/baseline-drift";
import type { BaselineSettingsService } from "../github/baseline-settings";
import type { BaselineConfigService, TaskEvalService } from "@andy/domain";
import type { SectionChatService } from "../section-chat-service";
import type { ItemChatService } from "../chat-item-service";
import type { EpicDraftService } from "../epic-draft-service";
import type { PlanChangeDraftService } from "../plan-change-draft-service";
import type { RefineChatService } from "../refine-chat-service";
import type { SpendSettingsService } from "../spend";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PullRequestMerger } from "../merge";
import {
  CROSS_PROJECT_TOOLS,
  projectsOfInput,
  refusedTarget,
  type ProjectAccess,
} from "../project-access";
import * as toolGroups from "./tool-groups";
import type { NextActionsReader } from "../next-actions";
import type { OnboardingReader } from "../onboarding";
import type { ProjectLogoService } from "../project-logos";
import type { RepoChoicesReader } from "../github/repo-choices";

/**
 * MCP tools: thin adapters over TicketService, RunService and the other domain services, the
 * same rules the REST API and UI use. Every caller passed the allow-list and acts as
 * `deps.actor` (`user:<uid>`, AI-19); owner-only rules decide through `can`. Each `tools-*.ts`
 * module registers its own tools and has one line in `tool-groups.ts` (AI-145).
 */

export interface ToolDeps {
  tracker: WorkTracker;
  service: TicketService;
  runs: RunService;
  projects: ProjectService;
  /** The daily digest (AI-70); the app always passes it, unit tests may not. */
  digest?: DigestReader;
  /** Needs-you email (AI-77); null or absent: not configured. */
  notifyEmail?: EmailNotifications | null;
  /** AI-479: email is off because the Resend key is malformed. */
  emailKeyInvalid?: boolean;
  /** The daily Needs-you digest email (AI-558); null or absent: email not configured. */
  dailyDigest?: DailyDigest | null;
  /** Clears a quota idle (AI-74); the app always passes it, unit tests may not. */
  quota?: QuotaClearer;
  /** The project brief's reads (AI-373, AI-484); the app always passes it, unit tests may not. */
  brief?: BriefService;
  /** The architecture foundation PR (AI-494); the app always passes it, unit tests may not. */
  architecture?: ArchitectureSeedService;
  /** Product and architecture sections' read (AI-738); the app always passes it, unit tests may not. */
  sections?: SectionService;
  /** Section edits in place (AI-740); the app always passes it, unit tests may not. */
  sectionEdits?: SectionEditService;
  /** Ask for changes (AI-742); the app always passes it, unit tests may not. */
  sectionChat?: SectionChatService;
  /** AI-645: Chat with Andy Intelligence (`chat`, `chat_history`, `chat_reset`). */
  itemChat?: ItemChatService;
  /** The first fill (AI-741); null without GitHub, absent in unit tests. */
  firstFill?: FirstFillService | null;
  /** The New dialog's sort (AI-916); the app always passes it, unit tests may not. */
  newWork?: NewWorkSortService;
  /** The refine chat (AI-436). */
  refineChat?: RefineChatService;
  /** Epic breakdowns (AI-383); absent or null: no breakdown tools, none in `list_needs_me`. */
  breakdowns?: EpicBreakdownService | null;
  /** Direct epic drafting (AI-527); absent or null: breakdown drafts start agent tasks. */
  epicDrafts?: EpicDraftService | null;
  /** Plan this change (AI-774); absent or null: no plan change tools, none in `list_needs_me`. */
  planChanges?: PlanChangeService | null;
  /** Its direct drafting turn (AI-774); null with `planChanges`. */
  planChangeDrafts?: PlanChangeDraftService | null;
  /** Auto-plan (AI-546): `run_auto_plan`; absent or null: no such tool. */
  autoPlan?: AutoPlan | null;
  /** The Reviews page (AI-584): `system_reviews` and its decision; absent or null: no such tools. */
  systemReviewsPage?: SystemReviewsPage | null;
  /** Improve runs (AI-1119): `improve_runs`; absent or null: no such tool. */
  improveRunsPage?: ImproveRunsPage | null;
  /** Task evals (AI-700): `task_evals`, `start_task_evals`, `add_task_eval_case`; absent or null: no such tools. */
  taskEvals?: TaskEvalService | null;
  /** Weekly reviews (AI-588): `run_system_review` (AI-591); absent or null: no such tool. */
  weeklyReviews?: WeeklyReviewService | null;
  /** Review rows in Needs-you (AI-591): `list_needs_me` and the counts; absent: none. */
  systemReviewAlerts?: SystemReviewAlertsReader | null;
  /** Config proposals from review findings (ADR-0097); absent or null: no config tools. */
  configProposals?: ConfigProposals | null;
  /** Change records (AI-941): shown by `list_config_changes` and `status`; absent: none. */
  changeRecords?: ChangeRecords | null;
  /** Autopilot (AI-717): its log and Undo; absent or null: no autopilot tools. */
  autopilot?: Autopilot | null;
  /** Do all on routine Needs-you groups (AI-925): `act_on_group`; absent or null: no such tool. */
  doAll?: NeedsYouBatch | null;
  /** The settings change log and revert (M4.12); absent or null: no change-log tools. */
  configRevert?: ConfigRevert | null;
  /** Model routing settings (AI-239); absent or null: no routing tools. */
  routing?: RoutingSettings | null;
  /** Milestones (AI-304); absent or null: no milestone tools. Never in an agent's tool list. */
  milestoneService?: MilestoneService | null;
  /** Work across projects (AI-198); the app always passes it, unit tests may not. */
  work?: WorkReader;
  /** Roadmaps over epics (AI-193); the app always passes it, unit tests may not. */
  roadmap?: RoadmapReader;
  /** The board's read (AI-296), shared with GET …/board; the app always passes it. */
  board?: BoardReader;
  /** A project's setup checklist (AI-287); the app always passes it, unit tests may not. */
  setup?: SetupChecklistReader;
  /** The Add project picker's repos (AI-562), for `list_installed_repos`; unit tests may not pass it. */
  repoChoices?: RepoChoicesReader;
  /** A project's onboarding steps (AI-381), in `project_setup`; unit tests may not pass it. */
  onboarding?: OnboardingReader;
  /** Baseline version and drift per repo, and the update PR (AI-496); unit tests may not pass it. */
  baselineDrift?: BaselineDriftService;
  /** Apply settings (AI-694); unit tests may not pass it. */
  baselineSettings?: BaselineSettingsService;
  /** Per-project baseline config (AI-586); the app always passes it, unit tests may not. */
  baselineConfig?: BaselineConfigService;
  /** Spend caps settings (AI-249); the app always passes it, unit tests may not. */
  spend?: SpendSettingsService;
  /** The global spend caps (AI-276); the app always passes it, unit tests may not. */
  globalSpendCaps?: GlobalSpendCaps;
  /** The model catalog (AI-477); the app always passes it, unit tests may not. */
  modelCatalog?: ModelCatalogService;
  /** The Dashboards reads (AI-295); absent: no `dashboard` tool. */
  dashboard?: DashboardReader;
  dora?: DoraReader;
  /** Stored cost totals per ticket (AI-455), for roll-ups; the app always passes it. */
  costs?: Pick<TicketCosts, "forTickets">;
  /** Cost ranges per ticket size (AI-457), for `board`; the app always passes it. */
  estimates?: Pick<CostEstimates, "pool">;
  /** The app's clock (the routes' `now`); absent: the system clock. */
  now?: () => Date;
  /** A project's next actions (AI-445); the app always passes it, unit tests may not. */
  nextActions?: NextActionsReader;
  /** What's new (AI-159); absent or null: no `whats_new` tool. */
  whatsNew?: WhatsNewReader | null;
  /** Releases (AI-183: M6.9); absent or null: no `list_releases` tool. */
  releases?: ReleaseReader | null;
  /** ADR numbers for sessions (AI-384); absent or null: no `reserve_adr_number`. */
  adrNumbers?: AdrNumbers | null;
  /** Project logos (AI-393); absent or null: no logo tools. */
  logos?: ProjectLogoService | null;
  /** Promote and rollback (AI-199: M6.12); absent or null: no `promote`, `rollback`, `list_release_requests`. */
  releaseRequests?: ReleaseService | null;
  /** PRs waiting for Andy's merge (AI-218), in `list_needs_me`; absent or null: none listed. */
  waitingMerges?: WaitingMergesReader | null;
  /** What each in-review PR waits on (AI-549), in `status`; absent or null: not shown. */
  prWaits?: PrWaitReader | null;
  /** The In flight view (AI-902), in `list_in_flight`; absent or null: tasks only. */
  inFlightView?: InFlightViewReader | null;
  /** Open high and critical dependency alerts (AI-498), in `list_needs_me`; absent or null: none. */
  dependencyAlerts?: Pick<DependencyAlertsReader, "read"> | null;
  /**
   * The plain alerts reader, never through the bumps (AI-539): MCP `status` and What's next count
   * alerts with it, so a read-only count starts no bump. Absent or null: those count no alerts.
   */
  alertCounts?: Pick<DependencyAlertsReader, "read"> | null;
  /**
   * Security bumps (AI-518): Start bump by hand (`start_bump`); with it, `dependencyAlerts`
   * reads through it, so each group carries its bump. Absent or null: no `start_bump`.
   */
  dependencyBumps?: DependencyBumps | null;
  /** Platform catch-ups (AI-522): Start catch-up by hand (`start_catch_up`). Absent or null: none. */
  catchUps?: CatchUps | null;
  /** AI-323: the digest's model-written summary; null where it isn't wired. */
  digestSummaries?: DigestSummaryService | null;
  /** AI-864: the weekly Needs-you report, in `digest`; absent or null: not shown. */
  needsYouWeekly?: NeedsYouWeekly | null;
  /** The app's public URL for page links in tool text (the digest links What's new); null in dev. */
  publicUrl?: string | null;
  /** Milestones (ADR-0131): `status` shows a ticket's milestone hold (AI-306); null holds any. */
  milestones?: MilestoneReader | null;
  /** A project's tickets through the ticket snapshot (AI-318); absent: a full read each call. */
  tickets?: ProjectTickets;
  /** Merge holds while a default branch is red (AI-382), in `status`; absent or null: none. */
  mergeHolds?: MergeHoldReader | null;
  /** Merge queues per repo (AI-860), for an epic's queue places in `status`; absent: none shown. */
  mergeQueues?: Pick<MergeQueueStore, "get"> | null;
  /**
   * The code host's agent task logs (AI-1176), for `run_log`; null without a connected code host,
   * absent in unit tests: `run_log` then answers that the log couldn't be read.
   */
  runLogs?: Pick<CodeHost, "workflowRunLog"> | null;
  /** Halting blockers (AI-901), in `list_needs_me` and the counts; absent: none. */
  criticalBlockers?: Pick<CriticalBlockersReader, "read"> | null;
  /** MCP `merge_pr` (AI-220); absent or null: no `merge_pr` tool. */
  merges?: PullRequestMerger | null;
  /** Signed-in email, shown by `status` so it doubles as the connection check. */
  email: string;
  /** The signed-in user as an actor, `user:<uid>` (AI-19): every write is recorded as this. */
  actor: EventActor;
  /** Who may read which project (AI-252: M8.3); the app's one rule, no default. */
  projectAccess: ProjectAccess;
}

/** The app's shared services the tools use: `ToolDeps` without the caller. */
export type ToolServices = Omit<ToolDeps, "email" | "actor" | "projectAccess">;

/** Wraps a tool's work into an MCP result: `run` below. */
export type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

/** A tool module's registration; each `tools-*.ts` exports one, listed in `tool-groups.ts`. */
export type ToolGroup = (server: McpServer, deps: ToolDeps, run: Run) => void;

/**
 * A tool's registration sets `_meta: CHAT_ACTION_META` to be offered as a Chat with Andy
 * Intelligence action (AI-646, ADR-0234): the chat can propose it, and Andy's confirm runs this
 * tool's handler. Default off. Never on merge, promote, rollback, spend caps, routing, secrets,
 * pause, cancel, archive or settings tools (`neverChatAction`).
 */
export const CHAT_ACTION_META = { chatAction: true } as const;

export const summary = (t: Ticket) => ({
  key: t.key,
  title: t.title,
  type: t.type,
  stage: t.stage,
  dorStatus: t.dorStatus,
  needsAttention: t.needsAttention,
  archived: t.archived,
});

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const groups: Record<string, ToolGroup> = toolGroups;
  const checked = withProjectAccess(server, deps.projectAccess, deps.actor);
  for (const register of Object.values(groups)) register(checked, deps, run);
}

type ToolCallback = (...args: unknown[]) => unknown;

/**
 * The server every tool group registers on (AI-252: M8.3). Before a handler runs, every project
 * its input names (`project`, and each ticket key's prefix) is checked; a refusal is the same "not
 * found" an unknown one gets. A call that names no project runs only for a tool listed in
 * `CROSS_PROJECT_TOOLS`; any other is refused (fail closed).
 */
export function withProjectAccess(
  server: McpServer,
  access: ProjectAccess,
  actor: EventActor,
): McpServer {
  const checked = Object.create(server) as McpServer;
  const register = server.registerTool.bind(server) as (
    name: string,
    config: { inputSchema?: unknown },
    cb: ToolCallback,
  ) => unknown;
  const guarded = (name: string, config: { inputSchema?: unknown }, cb: ToolCallback) =>
    // A tool without input gets only `extra`; one with input gets its parsed args first.
    register(name, config, async (...callArgs: unknown[]) => {
      const targets = config.inputSchema ? projectsOfInput(callArgs[0]) : [];
      if (targets.length === 0 && !(name in CROSS_PROJECT_TOOLS)) {
        console.error(
          JSON.stringify({
            severity: "ERROR",
            component: "project-access",
            message: "tool has no project scope",
            tool: name,
            actor,
          }),
        );
        return refuse("not found");
      }
      const refused = await refusedTarget(access, actor, targets);
      return refused ? refuse(refused.error) : cb(...callArgs);
    });
  checked.registerTool = guarded as unknown as McpServer["registerTool"];
  return checked;
}

const refuse = (error: string) =>
  run(() => Promise.reject(new WorkTrackerError("not_found", error)));

/**
 * Rule violations and not-found/conflict come back as tool errors Claude can read and act on.
 * Anything else is logged and hidden behind "internal error", as the REST API does.
 */
export async function run<T extends object>(fn: () => Promise<T>): Promise<CallToolResult> {
  try {
    const value = await fn();
    return {
      content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
      structuredContent: value as Record<string, unknown>,
    };
  } catch (caught) {
    // GitHub's API limit (AI-571) reads as what it is, with its reset time.
    const err = gitHubRateLimit(caught) ?? caught;
    if (err instanceof DomainError || err instanceof WorkTrackerError) {
      const details = err instanceof DomainError && err.details.length > 0;
      const text = details ? `${err.message}: ${err.details.join(", ")}` : err.message;
      return { isError: true, content: [{ type: "text", text }] };
    }
    const error = err instanceof Error ? err : new Error(String(err));
    console.error(
      JSON.stringify({
        severity: "ERROR",
        component: "mcp-tools",
        message: error.message,
        stack: error.stack,
      }),
    );
    return { isError: true, content: [{ type: "text", text: "internal error" }] };
  }
}
