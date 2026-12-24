/**
 * AI-366: one screenshot case per screen in src/router.tsx, at desktop and phone
 * (coverage.spec.ts). Keyed by the route's full path; src/router-screenshots.test.ts fails when a
 * route that renders a page has no entry here, so a new screen can't ship without a stored image.
 * Plain data with no Playwright import, so that Vitest test can read it.
 */
export interface Screen {
  /** The route's full path in src/router.tsx, e.g. "/p/$projectId/settings". */
  route: string;
  /** File name stem: `screen-<name>.png` at 1280×800, `phone-screen-<name>.png` at 390×844. */
  name: string;
  /**
   * The URL that opens it over the seeded fake API (e2e/fake-api.ts). Screens that need mocks or
   * clicks to open (dashboards, agent task) get them in coverage.spec.ts.
   */
  url: string;
  /** Text that shows once the screen has loaded. */
  ready: string;
  /** Also stored dark: `screen-<name>-dark.png` and `phone-screen-<name>-dark.png` (AI-379). */
  dark?: boolean;
}

export const SCREENS: Screen[] = [
  {
    route: "/all/inbox",
    name: "all-inbox",
    url: "/all/inbox",
    ready: "Dropping a card opens the ticket",
  },
  { route: "/all/board", name: "all-board", url: "/all/board", ready: "A board shows one project" },
  // AI-775: Product and Architecture under All projects ask for a project, as the board does.
  {
    route: "/all/product",
    name: "all-product",
    url: "/all/product",
    ready: "The Product page shows one project",
  },
  {
    route: "/all/architecture",
    name: "all-architecture",
    url: "/all/architecture",
    ready: "The Architecture page shows one project",
  },
  { route: "/all/board/list", name: "all-work", url: "/all/board/list", ready: "Story side panel" },
  { route: "/all/board/plan", name: "all-roadmap", url: "/all/board/plan", ready: "M2: Backups" },
  // AI-1081: Ideas shows one project, so under All projects it asks which.
  {
    route: "/all/board/ideas",
    name: "all-ideas",
    url: "/all/board/ideas",
    ready: "Ideas shows one project",
  },
  // AI-902: In flight shows one project, so under All projects it asks which.
  {
    route: "/all/board/in-flight",
    name: "all-in-flight",
    url: "/all/board/in-flight",
    ready: "In flight shows one project",
  },
  // AI-584: projects × review types; OPS has two runs, AI none.
  {
    route: "/all/insights",
    name: "all-reviews",
    url: "/all/insights",
    ready: "No recurring review yet",
  },
  {
    route: "/all/insights/metrics",
    name: "all-dashboards",
    url: "/all/insights/metrics",
    ready: "Metrics",
  },
  // AI-1119: no Improve run stored yet.
  {
    route: "/all/insights/improve",
    name: "all-improve",
    url: "/all/insights/improve",
    ready: "No Improve run has happened yet.",
  },
  // Opens the current project's settings (the first project in a fresh browser).
  {
    route: "/projects",
    name: "projects",
    url: "/projects",
    ready: "AI: Andy Intelligence settings",
  },
  { route: "/projects/new", name: "add-project", url: "/projects/new", ready: "Add project" },
  { route: "/p/$projectId", name: "board", url: "/p/ai", ready: "Story side panel", dark: true },
  {
    route: "/p/$projectId/t/$ticketRef",
    name: "ticket",
    url: "/p/ai/t/AI-1",
    ready: "Picking a project should feel like picking a tenant.",
    // AI-375: the ticket panel on direction A is checked in dark too.
    dark: true,
  },
  {
    route: "/p/$projectId/inbox",
    name: "inbox",
    url: "/p/ops/inbox",
    ready: "Rotate the deploy key",
    dark: true,
  },
  {
    route: "/p/$projectId/board/list",
    name: "work",
    url: "/p/ai/board/list",
    ready: "Story side panel",
  },
  {
    route: "/p/$projectId/board/plan",
    name: "roadmap",
    url: "/p/ops/board/plan",
    ready: "M2: Backups",
  },
  // AI-1081: every idea in one list, with Up next, Keep and Drop per row.
  {
    route: "/p/$projectId/board/ideas",
    name: "ideas",
    url: "/p/ai/board/ideas",
    ready: "to review",
  },
  // AI-902: tasks, in-review PRs and the Ready queue.
  {
    route: "/p/$projectId/board/in-flight",
    name: "in-flight",
    url: "/p/ai/board/in-flight",
    ready: "Waiting to start",
  },
  // AI-584: OPS's reviews: security with an open risk, a stale architecture run, two never run.
  {
    route: "/p/$projectId/insights",
    name: "reviews",
    url: "/p/ops/insights",
    ready: "Restore job can read every bucket",
    dark: true,
  },
  // AI-405: a milestone's own page: OPS's parked M2, with two epics, one with tickets in three lanes.
  {
    route: "/p/$projectId/m/$milestoneId",
    name: "milestone",
    url: "/p/ops/m/m2",
    ready: "Backups you can trust",
    dark: true,
  },
  {
    route: "/p/$projectId/settings",
    name: "project-settings",
    url: "/p/ai/settings",
    ready: "AI: Andy Intelligence settings",
    dark: true,
  },
  // AI-373: the brief step, with the brief read mocked (coverage.spec.ts) as the fake has no GitHub.
  {
    route: "/p/$projectId/setup",
    name: "setup",
    url: "/p/ai/setup",
    ready: "Write the brief on the Product page",
    dark: true,
  },
  // AI-189: M6.10: listings served (coverage.spec.ts) as the fake has no GitHub; the newest prod
  // deployment opened to its release notes.
  {
    route: "/p/$projectId/insights/releases",
    name: "releases",
    url: "/p/ai/insights/releases",
    ready: "Promote and rollback from the Releases page",
    dark: true,
  },
  // AI-774: the seeded project has no edits, so the plan change page shows its empty state.
  {
    route: "/p/$projectId/plan",
    name: "plan-change",
    url: "/p/ai/plan",
    ready: "No edits to plan.",
  },
  // AI-739: served (doc-page-fixtures.ts) as the fake has no GitHub.
  {
    route: "/p/$projectId/product",
    name: "product",
    url: "/p/ai/product",
    ready: "His limit is keyboard time",
    dark: true,
  },
  {
    route: "/p/$projectId/architecture",
    name: "architecture",
    url: "/p/ai/architecture",
    ready: "domain rules sit behind ports",
  },
  {
    route: "/p/$projectId/insights/metrics",
    name: "dashboards",
    url: "/p/ai/insights/metrics",
    ready: "18 deployments",
  },
  {
    route: "/p/$projectId/insights/improve",
    name: "improve",
    url: "/p/ai/insights/improve",
    ready: "No Improve run has happened yet.",
  },
  {
    route: "/p/$projectId/runs/$runId",
    name: "agent-task",
    url: "/p/ai/t/AI-3",
    ready: "Refining now",
    dark: true,
  },
  { route: "/settings/github", name: "github", url: "/settings/github", ready: "Connect GitHub" },
  {
    route: "/settings/models",
    name: "models",
    url: "/settings/models",
    ready: "Runs now",
    dark: true,
  },
  // AI-558: the e2e API has no email configured, so the page says how to turn it on.
  {
    route: "/settings/notifications",
    name: "notifications",
    url: "/settings/notifications",
    ready: "Daily digest",
  },
  // Opened without the state its "Connect GitHub" click stores, so it says to start again.
  {
    route: "/settings/github/callback",
    name: "github-callback",
    url: "/settings/github/callback",
    ready: "Start again from Settings",
  },
];
