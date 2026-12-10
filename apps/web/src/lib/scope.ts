/**
 * The global scope chosen in the project picker (ADR-0059: Project = workspace): one project
 * (`/p/<project>/…`) or all projects (`/all/…`). The URL is the source of truth; the last scope
 * seen in a URL is remembered so `/` opens the inbox where Andy left off.
 */
export type Scope = { kind: "all" } | { kind: "project"; projectId: string };

export const ALL: Scope = { kind: "all" };

/** The screens the header links to. Settings is global, so it is not a scoped section. */
export type Section = "inbox" | "board" | "dashboards" | "work" | "roadmap" | "reviews";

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

/** The section a path shows: the ticket page belongs to the board, everything else unscoped. */
export function sectionFromPath(pathname: string): Section | null {
  if (/^\/p\/[^/]+\/settings\/?$/.test(pathname)) return null;
  if (/^\/p\/[^/]+\/whats-new\/?$/.test(pathname)) return null; // So is What's new (AI-159).
  if (/^\/p\/[^/]+\/releases\/?$/.test(pathname)) return null; // Under What's new (AI-189).
  if (/^\/p\/[^/]+\/setup\/?$/.test(pathname)) return null; // A new project's setup (AI-373).
  // Product and Architecture (AI-739): their own sidebar links, not the board's.
  if (/^\/p\/[^/]+\/(product|architecture)\/?$/.test(pathname)) return null;
  if (/^\/(all|p\/[^/]+)\/inbox\/?$/.test(pathname)) return "inbox";
  if (/^\/(all|p\/[^/]+)\/dashboards\/?$/.test(pathname)) return "dashboards";
  if (/^\/(all|p\/[^/]+)\/work\/?$/.test(pathname)) return "work"; // AI-198
  if (/^\/(all|p\/[^/]+)\/roadmap\/?$/.test(pathname)) return "roadmap"; // AI-202
  if (/^\/(all|p\/[^/]+)\/reviews\/?$/.test(pathname)) return "reviews"; // AI-584
  if (/^\/p\/[^/]+\/m\/[^/]+\/?$/.test(pathname)) return "roadmap"; // A milestone (AI-405)
  if (/^\/(all\/board|p\/[^/]+)(\/|$)/.test(pathname)) return "board";
  return null;
}

/** Where a header link or picker choice goes. The board under All projects asks for a project. */
export function scopePath(scope: Scope, section: Section): string {
  if (scope.kind === "all") return `/all/${section}`;
  const base = `/p/${encodeURIComponent(scope.projectId)}`;
  return section === "board" ? base : `${base}/${section}`;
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
    { label: "Your computers", to: "/settings/runners" },
    { label: "Models", to: "/settings/models" },
    { label: "Email", to: "/settings/email" },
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
