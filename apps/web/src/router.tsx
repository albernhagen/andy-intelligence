import {
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  type RouterHistory,
} from "@tanstack/react-router";
import { parseWorkView, type WorkView } from "@andy/domain";
import { AppShell } from "@/components/AppShell";
import { NotFound } from "@/components/NotFound";
import { boardScrollKey, watchBoardViews } from "@/lib/board-scroll";
import { loadScope, scopeFromPath, scopePath, type Section } from "@/lib/scope";
import { parseIdeaSort, type IdeaSort } from "@/lib/ideas-review";
import { BoardPage } from "@/pages/BoardPage";
import { DashboardsPage } from "@/pages/DashboardsPage";
import { ImprovePage } from "@/pages/ImprovePage";
import { InFlightPage } from "@/pages/InFlightPage";
import { IdeasPage } from "@/pages/IdeasPage";
import { PickProjectPage } from "@/pages/PickProjectPage";
import { GitHubCallbackPage, GitHubPage } from "@/pages/GitHubPage";
import { InboxPage } from "@/pages/InboxPage";
import { NewProjectPage, ProjectsPage } from "@/pages/ProjectsPage";
import { NotificationSettingsPage } from "@/pages/NotificationSettingsPage";
import { ModelsPage } from "@/pages/ModelsPage";
import { ProjectSettingsPage } from "@/pages/ProjectSettingsPage";
import { movedOutSection, settingsSectionHash } from "@/lib/project-settings-sections";
import { SetupPage } from "@/pages/SetupPage";
import { readySearch } from "@/lib/ready";
import type { ReadyFilters } from "@andy/contracts";
import { ReleasesPage } from "@/pages/ReleasesPage";
import { RunPage } from "@/pages/RunPage";
import { TicketPage } from "@/pages/TicketPage";
import { RoadmapPage } from "@/pages/RoadmapPage";
import { ReviewsPage } from "@/pages/ReviewsPage";
import { ArchitecturePage, ProductPage } from "@/pages/DocPage";
import { MilestonePage } from "@/pages/MilestonePage";
import { PlanChangePage } from "@/pages/PlanChangePage";
import { WorkPage } from "@/pages/WorkPage";

/** A bare section link's screen; the old names (AI-775) open their new place. */
const BARE_SECTIONS: Readonly<Record<string, Section>> = {
  inbox: "inbox",
  board: "board",
  ideas: "ideas", // AI-1081
  insights: "insights",
  roadmap: "plan",
  milestones: "plan", // AI-1291
  work: "list",
  dashboards: "metrics",
  reviews: "insights",
};

const rootRoute = createRootRoute({
  // AI-630: a bare section link (`/inbox?item=…`) opens that screen in the last-used scope, query
  // kept, so a deep link needs no project. One check here instead of a route each.
  beforeLoad: ({ location }) => {
    const name = /^\/([a-z]+)\/?$/.exec(location.pathname)?.[1];
    const section = name && Object.hasOwn(BARE_SECTIONS, name) ? BARE_SECTIONS[name] : undefined;
    if (section)
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack redirects are thrown
      throw redirect({ href: scopePath(loadScope(), section) + location.searchStr, replace: true });
  },
  component: AppShell,
  notFoundComponent: NotFound,
});

/**
 * AI-1081: Board → Ideas replaced the Can pick chip, so an old `?view=can-pick` link on Stages or
 * List opens Ideas in the same scope.
 */
function canPickToIdeas({ location }: { location: { pathname: string; search: unknown } }) {
  const view = (location.search as { view?: unknown } | null)?.view;
  const scope = scopeFromPath(location.pathname);
  if (view === "can-pick" && scope)
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack redirects are thrown
    throw redirect({ href: scopePath(scope, "ideas"), replace: true });
}

const boardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/p/$projectId",
  component: BoardPage,
  beforeLoad: canPickToIdeas,
  // The Ready lane's sort (AI-37) and filters (AI-343), the work view chip (AI-187) and the filter
  // box's text (AI-400); unknown values read as unset.
  validateSearch: (
    search: Record<string, unknown>,
  ): { sort?: "score"; view?: WorkView; q?: string } & ReadyFilters => {
    const view = parseWorkView(search.view);
    const q = typeof search.q === "string" && search.q.trim() ? search.q.slice(0, 200) : undefined;
    return {
      ...(search.sort === "score" && { sort: "score" }),
      ...(view && { view }),
      ...(q && { q }),
      ...readySearch(search),
    };
  },
});

/** The Work list's view; an unknown or missing one reads as unset (the page shows Needs you). */
function workSearch(search: Record<string, unknown>): { view?: WorkView } {
  const view = parseWorkView(search.view);
  return view ? { view } : {};
}

/** Board → Ideas (AI-1081): the sort; newest when absent. */
function ideasSearch(search: Record<string, unknown>): { sort?: IdeaSort } {
  const sort = parseIdeaSort(search.sort);
  return sort === "newest" ? {} : { sort };
}

/** The inbox row to open (AI-549): a board card's link to its merge card names it. */
function inboxSearch(search: Record<string, unknown>): { item?: string } {
  const item = search.item;
  return typeof item === "string" && item.length > 0 && item.length <= 500 ? { item } : {};
}

function roadmapSearch(search: Record<string, unknown>): { sel?: string } {
  const sel = search.sel;
  return typeof sel === "string" && sel.length > 0 && sel.length <= 200 ? { sel } : {};
}

/**
 * An old URL (AI-775) that redirects to its new place, query string and hash kept, so links the
 * API still builds (review alerts' `/reviews#…`, spend notices) land on the same row. `target`
 * names the project as `$projectId`, as the route path does.
 */
function moved(path: string, target: string) {
  return createRoute({
    getParentRoute: () => rootRoute,
    path,
    beforeLoad: ({ location, params }) => {
      const { projectId } = params as { projectId?: string };
      const href = target.replace("$projectId", encodeURIComponent(projectId ?? ""));
      const hash = location.hash ? `#${location.hash}` : "";
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack redirects are thrown
      throw redirect({ href: href + location.searchStr + hash, replace: true });
    },
  });
}

/** URLs carry the picker's scope (lib/scope.ts): `/p/<project>/…` or `/all/…`. */
const routeTree = rootRoute.addChildren([
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    // Home is the inbox in the scope Andy last used (ADR-0059).
    beforeLoad: () => {
      throw redirect({ href: scopePath(loadScope(), "inbox"), replace: true });
    },
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all",
    beforeLoad: () => {
      throw redirect({ to: "/all/inbox", replace: true });
    },
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/inbox",
    component: InboxPage,
    validateSearch: inboxSearch,
  }),
  // Stages, Product and Architecture show one project, so under All projects they ask which.
  createRoute({ getParentRoute: () => rootRoute, path: "/all/board", component: PickProjectPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/product",
    component: PickProjectPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/architecture",
    component: PickProjectPage,
  }),
  // The board's List view (was Work, AI-198): both scopes; the view chip is in `?view=`.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/board/list",
    component: WorkPage,
    validateSearch: workSearch,
    beforeLoad: canPickToIdeas,
  }),
  // Plan (was Roadmap, AI-202; a board view until AI-1291): milestones and their epics, both scopes.
  createRoute({ getParentRoute: () => rootRoute, path: "/all/milestones", component: RoadmapPage }),
  // Ideas (AI-1081) shows one project, so under All projects it asks which.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/board/ideas",
    component: PickProjectPage,
  }),
  // In flight (AI-902) shows one project, so under All projects it asks which.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/board/in-flight",
    component: PickProjectPage,
  }),
  // Insights, State (was Reviews, AI-584): a grid of projects × review types.
  createRoute({ getParentRoute: () => rootRoute, path: "/all/insights", component: ReviewsPage }),
  // Insights, Metrics (was Dashboards, AI-117): both scopes.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/insights/metrics",
    component: DashboardsPage,
  }),
  // Insights, Improve (AI-1119): the weekly Improve runs, both scopes.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/all/insights/improve",
    component: ImprovePage,
  }),
  moved("/all/work", "/all/board/list"),
  moved("/all/roadmap", "/all/milestones"),
  moved("/all/board/plan", "/all/milestones"),
  moved("/all/reviews", "/all/insights"),
  moved("/all/dashboards", "/all/insights/metrics"),
  // `/projects` opens the current project's settings, or offers a first project (AI-46).
  createRoute({ getParentRoute: () => rootRoute, path: "/projects", component: ProjectsPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/projects/new",
    component: NewProjectPage,
  }),
  boardRoute.addChildren([
    // The ticket panel opens over the board, in its <Outlet /> (ADR-0059: UX foundation).
    createRoute({ getParentRoute: () => boardRoute, path: "t/$ticketRef", component: TicketPage }),
  ]),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/inbox",
    component: InboxPage,
    validateSearch: inboxSearch,
  }),
  // The board's views (AI-775): Stages is the project's root, where ticket panels open.
  moved("/p/$projectId/board", "/p/$projectId"),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/board/list",
    component: WorkPage,
    validateSearch: workSearch,
    beforeLoad: canPickToIdeas,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/milestones",
    component: RoadmapPage,
    // AI-622: the decision pane's selection: `m:<milestone id>` or an epic's key.
    validateSearch: roadmapSearch,
  }),
  // Ideas (AI-1081): every idea in one list, to choose what goes to Up next.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/board/ideas",
    component: IdeasPage,
    validateSearch: ideasSearch,
  }),
  // In flight (AI-902): tasks, in-review PRs with their state, and the Ready queue.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/board/in-flight",
    component: InFlightPage,
  }),
  // Insights (AI-775): State (today's Reviews), Metrics (was Dashboards), Releases.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/insights",
    component: ReviewsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/insights/metrics",
    component: DashboardsPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/insights/improve",
    component: ImprovePage,
  }),
  // Releases (AI-189: M6.10): project-scoped only, as releases are per project.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/insights/releases",
    component: ReleasesPage,
  }),
  moved("/p/$projectId/work", "/p/$projectId/board/list"),
  moved("/p/$projectId/roadmap", "/p/$projectId/milestones"),
  moved("/p/$projectId/board/plan", "/p/$projectId/milestones"),
  moved("/p/$projectId/reviews", "/p/$projectId/insights"),
  moved("/p/$projectId/dashboards", "/p/$projectId/insights/metrics"),
  // What's new (AI-159) and its old Digest URL (AI-341) became Insights' State view.
  moved("/p/$projectId/whats-new", "/p/$projectId/insights"),
  moved("/p/$projectId/digest", "/p/$projectId/insights"),
  moved("/p/$projectId/releases", "/p/$projectId/insights/releases"),
  // The brief sits atop the Product page; its edit form stays until AI-740 edits in place.
  moved("/p/$projectId/brief", "/p/$projectId/product"),
  // Product and Architecture (AI-739): project-scoped only, as each reads one project's repo files.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/product",
    component: ProductPage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/architecture",
    component: ArchitecturePage,
  }),
  // The brief's old edit form (AI-484) is gone: the brief follows the Product page (AI-744).
  moved("/p/$projectId/product/brief", "/p/$projectId/product"),
  // AI-774: the project's plan change, built from its Product and Architecture edits.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/plan",
    component: PlanChangePage,
  }),
  // A milestone's own page (AI-405): by id, as milestones have no readable key.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/m/$milestoneId",
    component: MilestonePage,
  }),
  // Old Ready page links (AI-298) open the board with the same filters (AI-343).
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/ready",
    // AI-343: the Ready page is gone; its filters are on the board's Ready lane (MCP list_ready stays).
    beforeLoad: ({ params, search }) => {
      throw redirect({ to: "/p/$projectId", params, search: readySearch(search), replace: true });
    },
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/settings",
    component: ProjectSettingsPage,
  }),
  // AI-695: `/p/<id>/settings/<section>` (as agents and people guess it) opens the section's hash.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/settings/$section",
    // AI-1238: a section that moved to an all-projects page (Notifications) opens that page.
    beforeLoad: ({ params }: { params: { projectId: string; section: string } }) => {
      const movedOut = movedOutSection(params.section);
      if (movedOut) redirect({ href: movedOut, replace: true, throw: true });
      redirect({
        to: "/p/$projectId/settings",
        params: { projectId: params.projectId },
        hash: settingsSectionHash(params.section),
        replace: true,
        throw: true,
      });
    },
  }),
  // AI-373: a new project's setup path, from create to first build.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/setup",
    component: SetupPage,
  }),
  // An agent task's own screen (AI-101); project-scoped only, as its URL names its project.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/p/$projectId/runs/$runId",
    component: RunPage,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/settings/github", component: GitHubPage }),
  createRoute({ getParentRoute: () => rootRoute, path: "/settings/models", component: ModelsPage }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/notifications",
    component: NotificationSettingsPage,
  }),
  // AI-792: Settings → Email became Settings → Notifications (AI-1238); old digest emails land.
  moved("/settings/email", "/settings/notifications"),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/github/callback",
    component: GitHubCallbackPage,
  }),
]);

/** Code-based routes (no router codegen plugin). Tests pass a memory history. */
export function makeRouter(history?: RouterHistory) {
  return watchBoardViews(
    createRouter({
      routeTree,
      ...(history ? { history } : {}),
      // AI-998: a ticket panel opens and closes without moving the board under it.
      scrollRestoration: true,
      getScrollRestorationKey: boardScrollKey,
    }),
  );
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}
