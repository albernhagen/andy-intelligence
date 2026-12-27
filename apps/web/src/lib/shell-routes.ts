import {
  BookOpen,
  ChartColumn,
  Inbox,
  Layers,
  Milestone,
  SquareKanban,
  type LucideIcon,
} from "lucide-react";
import { DOC_PAGES } from "@/lib/product-pages";
import {
  destinationOf,
  scopePath,
  settingsTabs,
  type Destination,
  type Scope,
  type Section,
} from "@/lib/scope";

/**
 * Every place the shell links to (AI-370), one list for the sidebar, the phone's bottom bar and the
 * command palette, so no layout offers a screen the others lack. A test checks every route in
 * `router.tsx` against it.
 */
export interface NavItem {
  label: string;
  to: string;
  current: boolean;
  /** The phone's bottom bar shows it with its label. */
  icon?: LucideIcon;
}

const DESTINATIONS: readonly { key: Destination; label: string; icon: LucideIcon }[] = [
  { key: "inbox", label: "Inbox", icon: Inbox },
  { key: "product", label: DOC_PAGES.product.label, icon: BookOpen },
  { key: "architecture", label: DOC_PAGES.architecture.label, icon: Layers },
  // AI-1291: milestones are where Andy steers, so Plan is a link of its own, not a Board view.
  { key: "plan", label: "Plan", icon: Milestone },
  { key: "board", label: "Board", icon: SquareKanban },
  { key: "insights", label: "Insights", icon: ChartColumn },
];

/**
 * The six destinations (AI-775, AI-1291), in the order Andy uses them: decide, steer, watch,
 * measure. The sidebar and the phone's bottom bar show the same six in both scopes; under All projects,
 * Product, Architecture and the board ask for a project first.
 */
export function destinations(scope: Scope, section: Section | null): NavItem[] {
  const current = section && destinationOf(section);
  return DESTINATIONS.map(({ key, label, icon }) => ({
    label,
    to: scopePath(scope, key),
    current: current === key,
    icon,
  }));
}

/** A view under a destination: its own URL, shown as a tab atop the page. */
export interface ViewItem extends NavItem {
  section: Section;
}

/**
 * The views under Board (Stages, Ideas, List, In flight; AI-902) and Insights (State first,
 * Metrics, Improve (AI-1119), Releases), AI-775. Releases are per project, so All projects has no
 * Releases view.
 */
export function viewLinks(
  scope: Scope,
  under: "board" | "insights",
  section: Section | null,
): ViewItem[] {
  const views: readonly [Section, string][] =
    under === "board"
      ? [
          ["board", "Stages"],
          ["ideas", "Ideas"],
          ["list", "List"],
          ["in-flight", "In flight"],
        ]
      : [
          ["insights", "State"],
          ["metrics", "Metrics"],
          ["improve", "Improve"],
          ...(scope.kind === "project" ? [["releases", "Releases"] as [Section, string]] : []),
        ];
  return views.map(([view, label]) => ({
    section: view,
    label,
    to: scopePath(scope, view),
    current: section === view,
  }));
}

/** The settings pages: this project's while one is in scope, then the global ones. */
export function settingsLinks(scope: Scope, pathname: string): NavItem[] {
  return settingsTabs(scope).map((t) => ({ ...t, current: pathname === t.to }));
}

/** Screens outside the destinations and settings, reached from the picker and the palette. */
export const PROJECTS_LINKS: readonly { label: string; to: string }[] = [
  { label: "Add project", to: "/projects/new" },
];

/** Screens under a destination, reached from its page and the palette. */
export function projectPageLinks(scope: Scope): { label: string; to: string }[] {
  if (scope.kind !== "project") return [];
  const base = `/p/${encodeURIComponent(scope.projectId)}`;
  // Setup (AI-430): always reachable from the palette, finished or not.
  return [{ label: "Setup", to: `${base}/setup` }];
}

/** Every page the shell can open in this scope: what the palette's "Go to" lists. */
export function shellLinks(scope: Scope, pathname = ""): { label: string; to: string }[] {
  // Views named with their destination, as the palette lists them alone: "Board: List".
  const views = (["board", "insights"] as const).flatMap((under) =>
    viewLinks(scope, under, null)
      .slice(1)
      .map((v) => ({ ...v, label: `${under === "board" ? "Board" : "Insights"}: ${v.label}` })),
  );
  return [
    ...destinations(scope, null),
    ...views,
    ...projectPageLinks(scope),
    ...settingsLinks(scope, pathname),
    ...PROJECTS_LINKS,
  ].map(({ label, to }) => ({ label, to }));
}

/**
 * Routes with no shell entry of their own, and how Andy reaches them. The router test fails on a
 * route that is in neither list.
 */
export const REACHED_OTHERWISE: Readonly<Record<string, string>> = {
  "/": "redirects to the remembered scope's inbox",
  "/all": "redirects to /all/inbox",
  "/projects": "opens the current project's settings, or offers a first project",
  "/p/$projectId/ready": "redirects to the board's Ready lane",
  "/p/$projectId/digest": "redirects to Insights (was What's new)",
  "/settings/email": "redirects to /settings/notifications; older digest emails link it",
  // AI-775: the old pages' URLs, each redirected to its new place with its query string.
  "/p/$projectId/board": "redirects to the board's Stages view, the project's root",
  "/p/$projectId/roadmap": "redirects to Plan",
  "/all/roadmap": "redirects to Plan",
  // AI-1291: Plan left the board for its own sidebar link.
  "/p/$projectId/board/plan": "redirects to Plan",
  "/all/board/plan": "redirects to Plan",
  "/p/$projectId/work": "redirects to the board's List view",
  "/all/work": "redirects to the board's List view",
  "/p/$projectId/dashboards": "redirects to Insights, Metrics",
  "/all/dashboards": "redirects to Insights, Metrics",
  "/p/$projectId/reviews": "redirects to Insights, State",
  "/all/reviews": "redirects to Insights, State",
  "/p/$projectId/whats-new": "redirects to Insights, State",
  "/p/$projectId/releases": "redirects to Insights, Releases",
  "/p/$projectId/brief": "redirects to the Product page",
  "/p/$projectId/product/brief": "redirects to the Product page",
  "/p/$projectId/settings/$section": "redirects to the settings section's hash",
  "/p/$projectId/t/$ticketRef":
    "a ticket: the palette finds it by key or title, or a card opens it",
  "/p/$projectId/runs/$runId": "an agent task: opened from its ticket's Activity",
  "/p/$projectId/m/$milestoneId":
    "a milestone: its Plan row, an epic panel's milestone chip, or the board's milestone groups",
  "/p/$projectId/plan":
    "the plan change: Plan this change on the Product or Architecture page, or its inbox row",
  "/p/$projectId/setup": "a new project's setup: Add project opens it, and the palette's Setup",
  "/settings/github/callback": "GitHub's return address after connecting",
};
