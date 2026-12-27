/**
 * The global scope chosen in the project picker (ADR-0059: Project = workspace): one project
 * (`/p/<project>/…`) or all projects (`/all/…`). The URL is the source of truth; the last scope
 * seen in a URL is remembered so `/` opens the inbox where Andy left off.
 */
export type Scope = { kind: "all" } | { kind: "project"; projectId: string };

export const ALL: Scope = { kind: "all" };

/**
 * The screens the sidebar links to and their views (AI-775): Inbox, Product, Architecture, Plan
 * (AI-1291: milestones, its own link), Board (Stages, Ideas, List, In flight) and Insights (State,
 * Metrics, Improve, Releases). Settings is global, so it is not a scoped section. Switching scope
 * keeps the screen.
 */
export type Section =
  | "inbox"
  | "product"
  | "architecture"
  | "board"
  | "plan"
  | "list"
  | "in-flight"
  | "ideas"
  | "insights"
  | "metrics"
  | "improve"
  | "releases";

/** The six sidebar links (AI-775, AI-1291); every section is one of them or a view under one. */
export type Destination = "inbox" | "product" | "architecture" | "plan" | "board" | "insights";

/** The link a section sits under: List and Ideas under Board, Metrics and Releases under Insights. */
export function destinationOf(section: Section): Destination {
  if (section === "list" || section === "in-flight" || section === "ideas") return "board";
  if (section === "metrics" || section === "improve" || section === "releases") return "insights";
  return section;
}

/** Each section's path after the scope prefix; Stages, the board, is the project's root. */
const SECTION_PATHS: Readonly<Record<Section, string>> = {
  inbox: "inbox",
  product: "product",
  architecture: "architecture",
  board: "board",
  plan: "milestones", // AI-1291: `/plan` is the plan change (AI-774).
  list: "board/list",
  "in-flight": "board/in-flight",
  ideas: "board/ideas",
  insights: "insights",
  metrics: "insights/metrics",
  improve: "insights/improve",
  releases: "insights/releases",
};

const PROJECT_ID = /^[a-z][a-z0-9]{0,9}$/;
const STORAGE_KEY = "andy.scope";

/** The scope a path names, or null for screens outside any scope (settings, projects). */
export function scopeFromPath(pathname: string): Scope | null {
  if (/^\/all(\/|$)/.test(pathname)) return ALL;
  const project = /^\/p\/([^/]+)/.exec(pathname)?.[1];
  return project ? { kind: "project", projectId: decode(project) } : null;
}

/** A bad escape (`/p/%zz`) must not crash the shell; the raw segment then shows "not found". */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The section a path shows: the ticket page belongs to the board, settings and setup to none. */
export function sectionFromPath(pathname: string): Section | null {
  if (/^\/p\/[^/]+\/settings\/?$/.test(pathname)) return null;
  if (/^\/p\/[^/]+\/setup\/?$/.test(pathname)) return null; // A new project's setup (AI-373).
  const scoped = /^\/(?:all|p\/[^/]+)(\/.*)?$/.exec(pathname);
  if (!scoped) return null;
  const rest = (scoped[1] ?? "").replace(/\/$/, "");
  // Product and Architecture (AI-739); the brief's edit form sits under Product (AI-775).
  const doc = /^\/(product|architecture)(\/|$)/.exec(rest)?.[1];
  if (doc) return doc as Section;
  if (rest === "/inbox") return "inbox";
  if (rest === "/plan") return "product"; // The plan change (AI-1009), reached from Product.
  if (rest === "/milestones") return "plan"; // AI-1291
  if (rest === "/board/list") return "list";
  if (rest === "/board/in-flight") return "in-flight";
  if (rest === "/board/ideas") return "ideas";
  if (rest === "/insights") return "insights";
  if (rest === "/insights/metrics") return "metrics";
  if (rest === "/insights/improve") return "improve"; // Improve runs (AI-1119), both scopes.
  if (pathname.startsWith("/p/") && rest === "/insights/releases") return "releases";
  if (/^\/m\/[^/]+$/.test(rest)) return "plan"; // A milestone (AI-405), under Plan.
  if (pathname.startsWith("/all")) return rest === "/board" ? "board" : null;
  return "board";
}

/**
 * Where a sidebar link, view tab or picker choice goes. Under All projects, Product, Architecture
 * and the board's Stages ask for a project; Releases is per project, so it opens State.
 */
export function scopePath(scope: Scope, section: Section): string {
  if (scope.kind === "all")
    return `/all/${SECTION_PATHS[section === "releases" ? "insights" : section]}`;
  const base = `/p/${encodeURIComponent(scope.projectId)}`;
  return section === "board" ? base : `${base}/${SECTION_PATHS[section]}`;
}

/** A project's settings page (AI-46), linked from the header while a project is in scope. */
export const projectSettingsPath = (projectId: string) =>
  `/p/${encodeURIComponent(projectId)}/settings`;

/**
 * The settings pages in order (AI-335): this project's while one is in scope, then the global
 * ones. The header's Settings menu, the phone's More and the tabs on each settings page share it.
 */
export function settingsTabs(scope: Scope): { label: string; to: string }[] {
  const project =
    scope.kind === "project"
      ? [{ label: "Project settings", to: projectSettingsPath(scope.projectId) }]
      : [];
  return [
    ...project,
    { label: "GitHub", to: "/settings/github" },
    { label: "Default models", to: "/settings/models" },
    { label: "Notifications", to: "/settings/notifications" },
  ];
}

/** "all" or "p:<project>": the stored form, also handy as a React key. */
export const scopeKey = (scope: Scope) => (scope.kind === "all" ? "all" : `p:${scope.projectId}`);

/** The remembered scope; All projects when nothing (or something invalid) is stored. */
export function loadScope(): Scope {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored?.startsWith("p:") && PROJECT_ID.test(stored.slice(2)))
      return { kind: "project", projectId: stored.slice(2) };
  } catch {
    // Storage blocked (private mode, policy): fall back to All projects.
  }
  return ALL;
}

export function saveScope(scope: Scope): void {
  // Only well-formed project IDs are stored, so a mistyped URL isn't remembered.
  if (scope.kind === "project" && !PROJECT_ID.test(scope.projectId)) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, scopeKey(scope));
  } catch {
    // Not remembering is fine; the URL still carries the scope.
  }
}
