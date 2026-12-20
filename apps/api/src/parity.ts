/**
 * Web UI and MCP parity registry (AI-300, epic AI-285; inventory:
 * `docs/architecture/ui-mcp-parity.md`). One entry per user action: the signed-in `/api` routes
 * the web calls and the MCP tools Claude calls for it. `parity.test.ts` fails when a route or a
 * tool is in no entry, when an entry names one that doesn't exist, or when an entry with only one
 * side gives no reason. Routes are `METHOD path` as Hono registers them (`:param`).
 *
 * Adding a route or a tool? Add it to its action here, or add the action. Only one side on
 * purpose? Say why in `oneSide`. Not built yet? Name the open ticket in `pending`.
 *
 * Which actions need both sides (ADR-0148): those Andy does from Claude (tickets, questions,
 * plans, milestones, runs). A web-only action must be on `WEB_ONLY_ALLOWED` (settings, or a flow
 * that needs a browser or returns a secret), and its routes may not touch those areas.
 */

import type { SettingName } from "./mcp/settings-catalog";

export interface ParityEntry {
  action: string;
  routes: readonly string[];
  tools: readonly string[];
  /** Required when `routes` or `tools` is empty: why this action has only one side. */
  oneSide?: string;
  /** An open ticket that closes a gap in this action, with what is missing. */
  pending?: { ticket: `AI-${number}`; missing: string };
  /** Field-level exceptions the route-and-tool check can't see. */
  note?: string;
  /**
   * The settings the action's routes write, by their `set_setting` name (AI-780): the MCP side is
   * one tool, so parity is checked per setting, not per tool name.
   */
  settings?: readonly SettingName[];
}

const P = "/api/projects/:projectId";
const T = `${P}/tickets/:ticketId`;
const DO_ALL = ["POST /api/needs-you/do-all/preview", "POST /api/needs-you/do-all/run"];

export const PARITY: readonly ParityEntry[] = [
  {
    action:
      "Needs-you inbox, with Waiting for your merge (AI-218), Security alerts (AI-498) and Reviews (AI-591); answer a question",
    routes: ["GET /api/needs-you", "POST /api/questions/:questionId/answer"],
    tools: ["list_needs_me", "answer_question"],
  },
  {
    action: "Run an auto-plan pass: start the current milestones' due drafts (AI-546)",
    routes: [`POST ${P}/auto-plan`],
    tools: ["run_auto_plan"],
  },
  {
    action:
      "See what Autopilot did on a project, undo one of its actions (AI-717), and run Do all on a routine Needs-you group through its rules (AI-925)",
    routes: [`GET ${P}/autopilot`, `POST ${P}/autopilot/actions/:actionId/undo`, ...DO_ALL],
    tools: ["list_autopilot_actions", "undo_autopilot_action", "act_on_group"],
  },
  {
    action: "Start a security bump for an alert group by hand (AI-518)",
    routes: [`POST ${P}/dependency-bumps`],
    tools: ["start_bump"],
  },
  {
    action: "Open a platform manual update ticket by hand (AI-522)",
    routes: [`POST ${P}/catch-ups`],
    tools: ["start_catch_up"],
  },
  {
    action: "Merge a PR through the repo's merge queue (AI-220, AI-388)",
    routes: [`POST ${P}/merges`],
    tools: ["merge_pr"],
    note: "Only the web route carries Andy's approval, which waives what the merge mode keeps for him (ADR-0157); merge_pr follows the mode, since coordinator sessions call it with Andy's MCP grant.",
  },
  {
    action: "Architecture foundation: read what the repo has, open the PR (AI-494)",
    routes: [`GET ${P}/architecture`, `POST ${P}/architecture`],
    tools: ["architecture_status", "seed_architecture"],
  },
  {
    action: "Product and architecture sections: read a page (AI-738), first fill (AI-741)",
    routes: [`GET ${P}/sections/:page`, `POST ${P}/first-fill`],
    tools: ["read_sections", "start_first_fill"],
  },
  {
    action:
      "Product and architecture sections: edit in place, list, discard, send as a docs PR (AI-740)",
    routes: [
      `GET ${P}/section-changes`,
      `PUT ${P}/section-changes/:sectionId`,
      `DELETE ${P}/section-changes/:sectionId`,
      `POST ${P}/section-changes/send`,
    ],
    tools: [
      "list_section_changes",
      "edit_section",
      "discard_section_change",
      "send_section_changes",
    ],
  },
  {
    action:
      "Plan this change: read, draft, answer, approve, send back or discard the plan change (AI-774)",
    routes: [
      `GET ${P}/plan-change`,
      `POST ${P}/plan-change/draft`,
      `POST ${P}/plan-change/answers`,
      `POST ${P}/plan-change/decision`,
      `DELETE ${P}/plan-change`,
      "GET /api/plan-changes/waiting",
    ],
    tools: [
      "read_plan_change",
      "plan_this_change",
      "answer_plan_change",
      "approve_plan_change",
      "send_back_plan_change",
      "discard_plan_change",
    ],
  },
  {
    action: "Project plan: submit, read, decide",
    routes: [
      `POST ${P}/plan`,
      `GET ${P}/plan`,
      "GET /api/project-plans/waiting",
      `POST ${P}/plan/decision`,
    ],
    tools: ["submit_project_plan", "list_needs_me", "approve_project_plan", "reject_project_plan"],
    note: "A Claude session writes the plan (plan-project.md); the web shows and decides it.",
  },
  {
    action: "Epic breakdown: start, submit, read, decide (AI-383)",
    routes: [
      `POST ${T}/breakdown/agent-task`,
      `POST ${T}/breakdown/draft`,
      `POST ${T}/breakdown`,
      `GET ${T}/breakdown`,
      "GET /api/epic-breakdowns/waiting",
      `POST ${T}/breakdown/decision`,
    ],
    tools: [
      "start_epic_breakdown",
      "submit_epic_breakdown",
      "list_needs_me",
      "approve_epic_breakdown",
      "reject_epic_breakdown",
    ],
    note: "One service (`EpicBreakdownService`; drafts through `EpicDraftService`, AI-527: direct on Claude when chat is on, else `RunService.requestEpicTask`), same caps and refusals. The web streams the draft (`/draft`); MCP `start_epic_breakdown` waits for it and `reject_epic_breakdown` redrafts. A Claude session can draft by hand (plan-epic.md).",
  },
  {
    action: "Project brief: submit",
    routes: [`POST ${P}/brief`],
    tools: ["submit_brief"],
    note: "A Claude session writes the brief (onboard.md); the web shows it.",
  },
  {
    action: "Project brief: read its state for the setup path (AI-373)",
    routes: [`GET ${P}/brief`],
    tools: ["brief_status"],
  },
  {
    action: "Project brief: read it and edit it after onboarding (AI-484)",
    routes: [`GET ${P}/brief/current`, `POST ${P}/brief/edit`],
    tools: ["read_brief", "edit_brief"],
  },
  {
    action: "Project brief: draft it from notes, read the draft (AI-412)",
    routes: [`POST ${P}/brief/draft/agent-task`, `GET ${P}/brief/draft`],
    tools: ["start_draft_brief", "brief_draft"],
  },
  {
    action:
      "Project brief: chat with Claude to draft it, read the conversation, start over (AI-421)",
    routes: [`POST ${P}/brief/chat`, `GET ${P}/brief/chat`, `DELETE ${P}/brief/chat`],
    tools: ["brief_chat", "brief_chat_reset"],
    note: "The web streams the reply as it is written (server-sent events); brief_chat returns it whole.",
  },
  {
    action: "Project brief: answer the draft's open questions, redraft with the answers (AI-502)",
    routes: [`POST ${P}/brief/draft/answers`, `POST ${P}/brief/draft/redraft`],
    tools: ["answer_brief_question", "redraft_brief"],
  },
  {
    action:
      "Project plan: chat with Claude to plan milestones, read the conversation, start over (AI-432)",
    routes: [`POST ${P}/plan/chat`, `GET ${P}/plan/chat`, `DELETE ${P}/plan/chat`],
    tools: ["plan_chat", "plan_chat_reset"],
    note: "The web streams the reply as it is written (server-sent events); plan_chat returns it whole.",
  },
  {
    action: "Project plan: answer its open questions, redraft with the answers (AI-486)",
    routes: [`POST ${P}/plan/answers`, `POST ${P}/plan/redraft`],
    tools: ["answer_plan_question", "redraft_project_plan"],
  },
  {
    action:
      "Shape an idea: chat with Claude to shape an idea into an epic, read the conversation, start over, record the proposal (AI-433)",
    routes: [
      `POST ${P}/ideate/chat`,
      `GET ${P}/ideate/chat`,
      `DELETE ${P}/ideate/chat`,
      `POST ${P}/ideate/chat/record`,
    ],
    tools: ["ideate_chat", "ideate_chat_reset", "ideate_chat_record"],
    note: "The web streams the reply as it is written (server-sent events); ideate_chat returns it whole.",
  },
  {
    action:
      "New: sort a description into ticket, epic or milestone with drafted fields, before creating it (AI-916)",
    routes: [`POST ${P}/new/sort`],
    tools: ["sort_new_work"],
  },
  {
    action:
      "Milestone: interview with Claude that drafts its epics and their tickets, read it, start over (AI-434), accept it to create them (AI-452), answer its questions, list the waiting ones (AI-485)",
    routes: [
      `POST ${P}/milestones/:milestoneId/interview`,
      `GET ${P}/milestones/:milestoneId/interview`,
      `DELETE ${P}/milestones/:milestoneId/interview`,
      `POST ${P}/milestones/:milestoneId/interview/accept`,
      `POST ${P}/milestones/:milestoneId/interview/answers`,
      "GET /api/milestone-interviews/waiting",
    ],
    tools: [
      "milestone_interview",
      "milestone_interview_reset",
      "milestone_interview_accept",
      "milestone_interview_answer",
      "list_needs_me",
    ],
    note: "The web streams the reply as it is written (server-sent events); milestone_interview returns it whole.",
  },
  {
    action:
      "Reviews page (AI-584): every review type's latest run per project and across projects, and earlier milestone-end reviews (AI-770); turn a finding into a ticket or dismiss it; Run now a weekly type (AI-591)",
    routes: [
      "GET /api/system-reviews",
      `GET ${P}/system-reviews`,
      `POST ${P}/system-reviews/:runId/findings/:findingId/decision`,
      `POST ${P}/system-reviews/:type/run`,
    ],
    tools: ["system_reviews", "decide_system_review_finding", "run_system_review"],
    note: "One service (`SystemReviewsPage`); every finding, a stored milestone-end review's included, is decided on its run.",
  },
  {
    action:
      "Task evals (AI-700): the latest eval runs with each case's result; start a run of the eval cases",
    routes: ["GET /api/task-evals", "POST /api/task-evals"],
    tools: ["task_evals", "start_task_evals"],
    note: "One service (`TaskEvalService`), same caps and refusals.",
  },
  {
    action:
      "Ticket: refine it in a chat with Claude, read the chat, start over, apply its proposal to the ticket (AI-436)",
    routes: [
      `POST ${T}/refine-chat`,
      `GET ${T}/refine-chat`,
      `DELETE ${T}/refine-chat`,
      `POST ${T}/refine-chat/apply`,
    ],
    tools: ["refine_chat", "refine_chat_reset", "refine_chat_apply"],
    note: "The web streams the reply as it is written (server-sent events); refine_chat returns it whole.",
  },
  {
    action: "Ticket: create, list, read, edit, parent, comment, ask a question",
    routes: [
      `POST ${P}/tickets`,
      `GET ${P}/tickets`,
      `GET ${T}`,
      "GET /api/tickets/:key",
      `GET ${T}/readiness`,
      `GET ${T}/questions`,
      `POST ${T}/questions`,
      `PATCH ${T}`,
      `POST ${T}/comments`,
    ],
    tools: [
      "create_ticket",
      "status",
      "list_work",
      "edit_ticket",
      "set_ticket_parent",
      "comment_ticket",
      "ask_question",
    ],
  },
  {
    action: "Ticket: move, rank, Up next, cancel, archive",
    routes: [`POST ${T}/stage`, `POST ${T}/up-next`, `POST ${T}/cancel`, `POST ${T}/archive`],
    tools: ["move_ticket", "set_up_next", "reorder_ticket", "cancel_ticket", "archive_ticket"],
  },
  {
    action: "Assumptions: accept, promote",
    routes: [
      `POST ${T}/assumptions/:assumptionId/accept`,
      `POST ${T}/assumptions/:assumptionId/promote`,
    ],
    tools: ["accept_assumption", "promote_assumption"],
  },
  {
    action: "Epic: its tickets and progress; recompute its stage (AI-865)",
    routes: [`GET ${T}/epic`, `POST ${T}/recompute-stage`],
    tools: ["status", "recompute_epic_stage"],
  },
  {
    action: "Start refine or build; have the platform fix a platform failure (AI-952)",
    routes: [`POST ${T}/runs`, `POST ${T}/platform-fix`],
    tools: ["refine", "build", "fix_platform"],
  },
  {
    action: "Worker",
    routes: [`GET ${T}/worker`, `PUT ${T}/worker`],
    tools: ["status", "set_worker"],
  },
  {
    action: "Ticket history and agent tasks",
    routes: [`GET ${T}/events`, `GET ${T}/runs`, `GET ${P}/runs/:runId`],
    tools: ["ticket_history", "list_runs", "get_run"],
  },
  {
    action: "Which layer set worker, tier and route",
    routes: [`GET ${T}/routing`],
    tools: ["status"],
  },
  {
    action: "In flight; work across projects; digest",
    routes: [
      `GET ${P}/in-flight`,
      `GET ${P}/in-flight/view`,
      "GET /api/work",
      "GET /api/now",
      `GET ${P}/digest`,
    ],
    tools: ["list_in_flight", "list_work", "now", "digest"],
    note: "AI-342 removed the board's In flight box (the cards and the Agents chip carry it); the web reads in-flight for the ticket status line, and a build's panel shows its branch and touches. AI-341 folded the Digest screen into What's new; AI-775 removed What's new (its URL opens Insights), so the web no longer reads the digest; MCP digest is unchanged. AI-545: the inbox's Now strip reads GET /api/now (MCP now): running, stuck, shipped today. AI-902: Board → In flight reads …/in-flight/view (MCP list_in_flight): tasks, in-review PRs with their state, the Ready queue.",
  },
  {
    action: "Retry the digest summary after it failed (AI-323)",
    routes: [`POST ${P}/digest/summary/retry`],
    tools: ["retry_digest_summary"],
    note: "AI-775 removed What's new, the summary's only web home, so the web neither starts nor retries it; MCP digest and retry_digest_summary still do. AI-784 replaces it with What changed (no model call) and retires or rehomes this summary.",
  },
  {
    action: "Dashboards; DORA metrics",
    routes: ["GET /api/dashboard", `GET ${P}/dashboard`, `GET ${P}/dora`],
    tools: ["dashboard"],
  },
  {
    action: "Upload, read or remove a project's logo (AI-393)",
    routes: [`GET ${P}/logo`, `PUT ${P}/logo`, `DELETE ${P}/logo`],
    tools: ["get_project_logo", "set_project_logo", "remove_project_logo"],
  },
  {
    action: "Project list and settings",
    routes: ["GET /api/projects", `GET ${P}`, `PATCH ${P}`, `PUT ${P}/autonomy`],
    tools: ["list_projects", "get_project_settings", "set_setting"],
    settings: [
      "autonomy",
      "autoBuild",
      "autoBuildMaxSize",
      "autoBump",
      "autopilot",
      "autoCatchUp",
      "autoPlan",
      "autoRefine",
      "dailyQuestionCap",
      "checkCommands",
      "systemReviews",
      "defaultWorker",
      "deployKind",
      "emailNotifications",
      "environments",
      "mergeMode",
      "milestonesInOrder",
      "parallelBuilds",
      "paused",
      "epicRunsAtOnce",
      "runsAtOnce",
      "spendCaps",
    ],
    note: "Except Builds: web only, ADR-0063 (Builds is set only in the app). Over MCP `mergeMode` and `autonomy` never loosen merge mode (ADR-0124, AI-776). `spendCaps` is also its own route, below.",
  },
  {
    action: "Project setup checklist",
    routes: [`GET ${P}/setup`],
    tools: ["project_setup"],
  },
  {
    action: "Onboarding steps: read, mark a hand step done (AI-381)",
    routes: [`GET ${P}/onboarding`, `POST ${P}/onboarding/marks`],
    tools: ["project_setup"],
    note: "`project_setup` returns the steps as `onboarding` and marks with `mark`.",
  },
  {
    action:
      "Platform files version and out-of-date files per repo; open the App's update PR (AI-496)",
    routes: [`GET ${P}/baseline`, `POST ${P}/baseline/update`, `POST ${P}/baseline/settings`],
    tools: ["baseline_status", "open_baseline_update", "apply_baseline_settings"],
  },
  {
    action:
      "Configure a project's platform files: each item follow, off or keep local with a reason; skip a manual update (AI-586)",
    routes: [
      `GET ${P}/baseline-config`,
      `PUT ${P}/baseline-config/items`,
      `PUT ${P}/baseline-config/catch-up-skips`,
    ],
    tools: ["get_baseline_config", "set_setting"],
    settings: ["baselineItem", "catchUpSkip"],
  },
  {
    action: "Create a project",
    routes: ["POST /api/projects"],
    tools: ["create_project"],
  },
  {
    action:
      "Add project's repo picker: repos the GitHub App can see, with suggested name and key (AI-562)",
    routes: ["GET /api/github/repos"],
    tools: ["list_installed_repos"],
  },
  {
    action: "Settings changes: list, revert",
    routes: [`GET ${P}/config-changes`, `POST ${P}/config-changes/:changeId/revert`],
    tools: ["list_settings_changes", "revert_settings_change"],
  },
  {
    action: "Config proposals: list, accept, reject, sweep, switch scope (AI-567)",
    routes: [
      "GET /api/config-changes",
      "POST /api/config-changes/decide",
      "POST /api/config-changes/:changeId/accept",
      "POST /api/config-changes/:changeId/reject",
      "POST /api/config-changes/:changeId/scope",
      `POST ${P}/config-proposals/sweep`,
    ],
    tools: [
      "list_config_changes",
      "accept_config_change",
      "reject_config_change",
      "set_config_change_scope",
      "sweep_config_proposals",
    ],
  },
  {
    action: "Needs-you email: configured?, test send",
    routes: ["GET /api/notify/email", "POST /api/notify/email/test"],
    tools: ["set_setting", "test_email"],
    settings: ["emailNotifications"],
    note: "Today's count and the cap are web only; MCP reports whether email is configured and whether the key is invalid.",
  },
  {
    action: "Daily Needs-you digest email: read and change on/off and hour, send now (AI-558)",
    routes: ["PATCH /api/notify/email/digest", "POST /api/notify/email/digest/send"],
    tools: ["set_setting", "send_digest_now"],
    settings: ["dailyDigest"],
    note: "The web reads the settings from GET /api/notify/email (`digest`); set_setting `dailyDigest` with no value reads them.",
  },
  {
    action: "Quota: read, clear idle",
    routes: ["GET /api/quota", "POST /api/quota/clear"],
    tools: ["get_quota", "clear_quota_idle"],
  },
  {
    action: "Spend: caps and spend (project, global, per provider), history, revert",
    routes: [
      `GET ${P}/spend`,
      `GET ${P}/spend/providers`,
      `PUT ${P}/spend-caps`,
      "GET /api/spend-caps",
      "PUT /api/spend-caps",
      "GET /api/spend-caps/changes",
      "POST /api/spend-caps/changes/:changeId/revert",
    ],
    tools: ["get_spend", "set_setting", "list_spend_cap_changes", "revert_spend_cap_change"],
    settings: ["spendCaps", "globalSpendCaps"],
  },
  {
    action: "Model catalog: read (aliases, prices, prices to confirm), confirm a price, history",
    routes: [
      "GET /api/models/catalog",
      "PUT /api/models/catalog/:modelId/price",
      "GET /api/models/catalog/changes",
    ],
    tools: ["get_model_catalog", "confirm_model_price"],
    note: "The change log is web only; MCP get_model_catalog shows the catalog as it stands.",
  },
  {
    action: "Routing: read, edit (global, project), confirm a project's, history, revert",
    routes: [
      "GET /api/routing",
      "PUT /api/routing",
      `PUT ${P}/routing`,
      `POST ${P}/routing/confirm`,
      "GET /api/routing/changes",
      "POST /api/routing/changes/:changeId/revert",
    ],
    tools: [
      "get_routing",
      "set_setting",
      "confirm_routing",
      "list_routing_changes",
      "revert_routing_change",
    ],
    settings: ["tierRoutes", "providerRouting", "groupTier", "sizeTier"],
  },
  {
    action: "Who am I",
    routes: ["GET /api/me"],
    tools: ["status"],
  },
  {
    action: "Ranked Ready list",
    routes: [`GET ${P}/ready`],
    tools: ["list_ready"],
    note: "AI-343 removed the web Ready page: the board's Ready lane filters by size, risk and confidence with the same rule (matchesReadyFilters), and /ready opens the board. Cards show the scores and the ticket panel the reasons, so no web list repeats them. The route and list_ready stay.",
  },
  {
    action: "Roadmap; milestone map",
    routes: ["GET /api/roadmap", `GET ${P}/roadmap`, `GET ${P}/milestone-map`],
    tools: ["roadmap", "milestone_map"],
    note: "Both return milestones in order with their epics, and No milestone (AI-305); the web Roadmap screen (AI-202) shows it.",
  },
  {
    action: "What's next: a project's next actions (AI-445)",
    routes: [`GET ${P}/next-actions`],
    tools: ["next_actions"],
  },
  {
    action: "What's new",
    routes: [`GET ${P}/whats-new`],
    tools: ["whats_new"],
  },
  {
    action: "Releases: deployments with their tickets and release notes (AI-183: M6.9)",
    routes: [`GET ${P}/releases`],
    tools: ["list_releases"],
  },
  {
    action: "Promote and rollback, and their requests (AI-199: M6.12)",
    routes: [
      `POST ${P}/releases/promote`,
      `POST ${P}/releases/rollback`,
      `GET ${P}/releases/requests`,
    ],
    tools: ["promote", "rollback", "list_release_requests"],
  },
  {
    action: "Shape an idea",
    routes: [`POST ${P}/ideate`],
    tools: ["ideate"],
    note: "The web's Shape an idea form on the board (AI-299) starts a shape-an-idea agent task (`POST …/ideate/agent-task`), which records its result through the same service and caps as this route and the tool.",
  },
  {
    action: "Milestones: list, create, edit, set status, attach or detach an epic",
    routes: [
      `GET ${P}/milestones`,
      `POST ${P}/milestones`,
      `PATCH ${P}/milestones/:milestoneId`,
      `PUT ${T}/milestone`,
    ],
    tools: [
      "list_milestones",
      "create_milestone",
      "edit_milestone",
      "set_milestone_status",
      "set_epic_milestone",
    ],
    note: "The web sets status and attaches from the epic panel and the roadmap (AI-311), and reorders on the roadmap (AI-324). PATCH covers edit_milestone (order included) and set_milestone_status (ADR-0136). The milestone page (AI-405) does the same writes; its New epic is `POST …/tickets` (type epic) then this PUT, as MCP is create_ticket then set_epic_milestone, and its epic reorder is `PATCH …/tickets/:ticketId` rank, as MCP is reorder_ticket (a top-level epic's lane is its milestone's epics). The shell's New dialog (AI-682) creates a milestone with this POST then approves it with this PATCH, and an epic with `POST …/tickets` then this PUT, as MCP create_milestone + set_milestone_status and create_ticket + set_epic_milestone.",
  },
  {
    action: "Start a project agent task (plan a project, shape an idea)",
    routes: [`POST ${P}/plan/agent-task`, `POST ${P}/ideate/agent-task`],
    tools: ["start_plan_project", "start_ideate"],
    note: "One service (`RunService.requestProjectTask`, AI-134), same caps and refusals (AI-320). The web starts plan-project from the project settings' Project plan card and Shape an idea from the board (AI-299).",
  },
  // ── One side on purpose ─────────────────────────────────────────────────────
  {
    action: "OAuth consent",
    routes: ["POST /api/oauth/approve"],
    tools: [],
    oneSide: "The browser half of MCP sign-in.",
  },
  {
    action: "GitHub App setup",
    routes: ["GET /api/github", "GET /api/github/manifest", "POST /api/github/connect"],
    tools: [],
    oneSide: "GitHub's manifest flow needs a browser.",
  },
  {
    action: "Reserve an ADR number for a ticket (AI-384)",
    routes: [],
    tools: ["reserve_adr_number"],
    oneSide: "Only sessions write ADRs; the web has nothing to number.",
  },
  {
    action: "What each in-review PR waits on (AI-549)",
    routes: [`GET ${P}/pr-waits`],
    tools: ["status"],
    note: "The board's cards read the project's list; MCP status returns one ticket's prWait.",
  },

  // ── Open gaps, each with its ticket ─────────────────────────────────────────
  {
    action: "The board, every stage",
    routes: [`GET ${P}/board`],
    tools: ["board"],
  },
];

/**
 * Web-only actions allowed without an MCP tool (ADR-0148): settings may be web-only for new work,
 * plus flows that need a browser or return a secret. Existing MCP tools stay. Adding a web-only
 * action means adding its name here; a ticket, question, plan, milestone or run action can't be.
 */
export const WEB_ONLY_ALLOWED: ReadonlySet<string> = new Set(["OAuth consent", "GitHub App setup"]);

/**
 * Routes in the areas Andy works in from Claude; an action touching one always needs a tool.
 * Matched by path segment, singular or plural, and any `plan-…` segment (`plan-project`). Best
 * effort: the allow-list stays the main control, and review checks a name added to it.
 */
export const CLAUDE_AREA_ROUTE =
  /\/(tickets?|questions?|needs-you|plans?|plan-[a-z-]+|project-plans|milestones?|runs?|agent-tasks?|epics?|ideate|roadmap)(\/|$)/;

/** What breaks the ADR-0148 rule: web-only actions off the allow-list or in a Claude area. */
export function webOnlyViolations(
  entries: readonly ParityEntry[],
  allowed: ReadonlySet<string> = WEB_ONLY_ALLOWED,
): string[] {
  const violations: string[] = [];
  for (const e of entries) {
    if (e.routes.length === 0 || e.tools.length > 0) continue;
    if (!allowed.has(e.action)) {
      violations.push(`${e.action}: web only but not on WEB_ONLY_ALLOWED`);
    }
    const inArea = e.routes.filter((r) => CLAUDE_AREA_ROUTE.test(r.split(" ")[1] ?? ""));
    if (inArea.length > 0) {
      violations.push(`${e.action}: needs an MCP tool (${inArea.join(", ")})`);
    }
  }
  return violations;
}
