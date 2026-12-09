import { ChartColumn, Inbox, SquareKanban, type LucideIcon } from "lucide-react";
import { scopePath, settingsTabs, type Scope, type Section } from "@/lib/scope";

/**
 * Every place the shell links to (AI-370), one list for the sidebar, the phone's bottom bar and the
 * command palette, so no layout offers a screen the others lack. A test checks every route in
 * `router.tsx` against it.
 */
export interface NavItem {
  label: string;
  to: string;
  current: boolean;
  /** Shown in the phone's bottom bar; the rest go under More. */
  icon?: LucideIcon;
}

/**
 * The destinations (AI-335). Inbox leads: it is where Andy decides. What's new and Releases are per
 * project; Releases has its own entry (AI-550), so what shipped is one click away.
 */
export function destinations(scope: Scope, pathname: string, section: Section | null): NavItem[] {
  const items: NavItem[] = [
    { label: "Inbox", to: scopePath(scope, "inbox"), current: section === "inbox", icon: Inbox },
    {
      label: "Board",
      to: scopePath(scope, "board"),
      current: section === "board",
      icon: SquareKanban,
    },
    { label: "Roadmap", to: scopePath(scope, "roadmap"), current: section === "roadmap" },
    { label: "Work", to: scopePath(scope, "work"), current: section === "work" },
    {
      label: "Dashboards",
      to: scopePath(scope, "dashboards"),
      current: section === "dashboards",
      icon: ChartColumn,
    },
    // AI-584: every review type's latest run, per project or as a grid across projects.
    { label: "Reviews", to: scopePath(scope, "reviews"), current: section === "reviews" },
  ];
  if (scope.kind === "project") {
    const base = `/p/${encodeURIComponent(scope.projectId)}`;
    items.push(
      { label: "What's new", to: `${base}/whats-new`, current: /\/whats-new\/?$/.test(pathname) },
      { label: "Releases", to: `${base}/releases`, current: /\/releases\/?$/.test(pathname) },
    );
  }
  return items;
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
  return [
    ...destinations(scope, pathname, null),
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
  "/projects": "opens the current project's settings, or offers a first project (AI-46)",
  "/p/$projectId/ready": "redirects to the board's Ready lane (AI-343)",
  "/p/$projectId/digest": "redirects to What's new (AI-341)",
  "/p/$projectId/settings/$section": "redirects to the settings section's hash (AI-695)",
  "/p/$projectId/t/$ticketRef":
    "a ticket: the palette finds it by key or title, or a card opens it",
  "/p/$projectId/runs/$runId": "an agent task: opened from its ticket's Activity",
  "/p/$projectId/m/$milestoneId":
    "a milestone: its roadmap row, an epic panel's milestone chip, or the board's milestone groups (AI-405)",
  "/p/$projectId/setup":
    "a new project's setup: Add project opens it, and the board's setup bar (AI-373)",
  "/p/$projectId/brief":
    "the project brief: the Roadmap header's Brief link and Project settings → Setup (AI-484)",
  "/settings/github/callback": "GitHub's return address after connecting",
};
