import type { ParityEntry } from "./types";
import { P, T } from "./paths";

/**
 * Planning: the brief, plan changes, epic breakdowns, auto-plan, milestones, the roadmap and next
 * actions. Part of the parity registry (`../parity.ts`, AI-300).
 */

export const PLANNING_PARITY: readonly ParityEntry[] = [
  {
    action: "Run an auto-plan pass: start the current milestones' due drafts (AI-546)",
    routes: [`POST ${P}/auto-plan`],
    tools: ["run_auto_plan"],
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
    action: "Project brief: read its state for the setup path (AI-373)",
    routes: [`GET ${P}/brief`],
    tools: ["brief_status"],
  },
  {
    action: "Project brief: read it with its answers (AI-484; the Product page writes it, AI-960)",
    routes: [`GET ${P}/brief/current`],
    tools: ["read_brief"],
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
];
