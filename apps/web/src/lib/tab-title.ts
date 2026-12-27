import { DOC_PAGES } from "@/lib/product-pages";
import type { Scope } from "@/lib/scope";

/** What every tab read before AI-553, and still the title of a screen this file doesn't name. */
export const APP_TITLE = "andy-intelligence";

const PROJECT = "[^/]+";
const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;

/** Scoped screens: `/p/<project>/<rest>` or `/all/<rest>`, by their rest (router.tsx). */
const SCOPED_PAGES: readonly [RegExp, string][] = [
  [/^\/?$/, "Board"],
  [/^\/board\/?$/, "Board"],
  [/^\/inbox\/?$/, "Inbox"],
  [/^\/milestones\/?$/, "Plan"], // AI-1291
  // The board's and Insights' views (AI-775).
  [/^\/board\/list\/?$/, "List"],
  [/^\/board\/in-flight\/?$/, "In flight"],
  [/^\/board\/ideas\/?$/, "Ideas"], // AI-1081
  [/^\/insights\/?$/, "Insights"],
  [/^\/insights\/metrics\/?$/, "Metrics"],
  [/^\/insights\/improve\/?$/, "Improve"], // AI-1119
  [/^\/insights\/releases\/?$/, "Releases"],
  [/^\/m\/[^/]+\/?$/, "Milestone"],
  [/^\/ready\/?$/, "Ready"],
  [/^\/settings\/?$/, "Settings"],
  [/^\/settings\/[^/]+\/?$/, "Settings"], // Redirects to the section's hash (AI-695).
  [/^\/product\/brief\/?$/, "Brief"],
  [/^\/product\/?$/, DOC_PAGES.product.label], // AI-739
  [/^\/architecture\/?$/, DOC_PAGES.architecture.label],
  [/^\/plan\/?$/, "Plan change"], // AI-774
  [/^\/setup\/?$/, "Setup"],
  [/^\/runs\/[^/]+\/?$/, "Run"],
];

/** Screens outside any scope: they name the page only. */
const GLOBAL_PAGES: readonly [RegExp, string][] = [
  [/^\/projects\/?$/, "Projects"],
  [/^\/projects\/new\/?$/, "Add project"],
  [/^\/settings\/github(\/callback)?\/?$/, "GitHub"],
  [/^\/settings\/models\/?$/, "Default models"],
  [/^\/settings\/notifications\/?$/, "Notifications"],
];

/**
 * The page and scope a path shows, for the browser tab (AI-553): "Inbox · medi",
 * "Plan · all projects", a ticket as "AI-553 · ai", settings as "Models". Null for a path no
 * screen claims, so the tab keeps the app's name.
 */
export function pageTitle(pathname: string): string | null {
  const ticket = new RegExp(`^/p/(${PROJECT})/t/([^/]+)/?$`).exec(pathname);
  if (ticket?.[1] && ticket[2]) {
    const project = decode(ticket[1]);
    const ref = decode(ticket[2]);
    const key = TICKET_KEY.test(ref) ? ref.toUpperCase() : `${project.toUpperCase()}-${ref}`;
    return `${key} · ${project}`;
  }
  const scoped = new RegExp(`^/(all|p/(${PROJECT}))(/.*)?$`).exec(pathname);
  if (scoped) {
    const scope = scoped[2] ? decode(scoped[2]) : "all projects";
    const page = SCOPED_PAGES.find(([re]) => re.test(scoped[3] ?? ""))?.[1];
    return page ? `${page} · ${scope}` : null;
  }
  return GLOBAL_PAGES.find(([re]) => re.test(pathname))?.[1] ?? null;
}

/** The tab title: "[3] Inbox · medi" while 3 wait in scope, the page alone at 0 or unknown. */
export function tabTitle(pathname: string, waiting: number | null): string {
  const page = pageTitle(pathname) ?? APP_TITLE;
  return waiting ? `[${waiting}] ${page}` : page;
}

/** Waiting in a scope: one project's count, or the total under All projects. */
export function waitingInScope(
  counts: { total: number; byProject: ReadonlyMap<string, number> } | null,
  scope: Scope,
): number | null {
  if (!counts) return null;
  return scope.kind === "all" ? counts.total : (counts.byProject.get(scope.projectId) ?? 0);
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
