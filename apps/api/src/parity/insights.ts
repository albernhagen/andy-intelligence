import type { ParityEntry } from "./types";
import { P } from "./paths";

/**
 * Insights and status reads: reviews, Improve runs, task evals, in flight, dashboards,
 * What's new and change records. Part of the parity registry (`../parity.ts`, AI-300).
 */

export const INSIGHTS_PARITY: readonly ParityEntry[] = [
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
      "Improve runs under Insights (AI-1119): what each weekly Improve run chose, its evidence and the PRs it opened, per project and across projects",
    routes: ["GET /api/improve-runs", `GET ${P}/improve-runs`],
    tools: ["improve_runs"],
    note: "One service (`ImproveRunsPage`); MCP wraps the cross-project list in `projects`.",
  },
  {
    action:
      "Task evals (AI-700): the latest eval runs with each case's result; start a run of the eval cases; add a past agent task as a case (AI-1195)",
    routes: ["GET /api/task-evals", "POST /api/task-evals", `POST ${P}/runs/:runId/eval-case`],
    tools: ["task_evals", "start_task_evals", "add_task_eval_case"],
    note: "One service (`TaskEvalService`), same caps and refusals.",
  },
  {
    action: "In flight; work across projects",
    routes: [`GET ${P}/in-flight`, `GET ${P}/in-flight/view`, "GET /api/work", "GET /api/now"],
    tools: ["list_in_flight", "list_work", "now"],
    note: "AI-342 removed the board's In flight box (the cards and the Agents chip carry it); the web reads in-flight for the ticket status line, and a build's panel shows its branch and touches. AI-1535 removed the project digest. AI-545: the inbox's Now strip reads GET /api/now (MCP now): running, stuck, shipped today. AI-902: Board → In flight reads …/in-flight/view (MCP list_in_flight): tasks, in-review PRs with their state, the Ready queue.",
  },
  {
    action: "Dashboards; DORA metrics",
    routes: ["GET /api/dashboard", `GET ${P}/dashboard`, `GET ${P}/dora`],
    tools: ["dashboard"],
    note: "AI-1258: both answers carry `scorers`, the scorer pass rates Insights → Metrics shows, from the same reader.",
  },
  {
    action: "What's new",
    routes: [`GET ${P}/whats-new`],
    tools: ["whats_new"],
  },
  {
    action: "Change records: did a merged improvement help? (AI-941)",
    routes: [`GET ${P}/change-records`, `GET ${P}/change-records/:recordId`],
    tools: ["list_config_changes", "status"],
    note: "MCP: `list_config_changes` with `id` (`changeRecord`) or `status: measured`; `status` on a platform fix ticket.",
  },
];
