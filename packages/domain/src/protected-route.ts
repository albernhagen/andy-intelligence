import type { Ticket } from "@andy/contracts";
import { globToRegExp } from "./gate";
import { effectiveOverrides } from "./overrides";

/**
 * The paths a build agent can't edit: the executor profile's any-depth `Edit` denies
 * (`platform/executor/profile.json`, ADR-0413), as globs. Every other path, owner-merge files
 * included, a build edits and publishes; the gate holds a PR with an owner-merge file for Andy's
 * merge. A test keeps this list equal to the profile's.
 */
export const BUILD_DENIED_GLOBS: readonly string[] = [
  "**/.github/*.*",
  "**/.github/actions/**",
  "**/CODEOWNERS",
  "**/platform/executor/**",
  "**/platform/actions/**",
  "**/template/infra/**",
  "**/.terraform-version",
  "**/.mcp.json",
  "**/.claude/**",
  "**/.git/**",
];

/** How many paths a note names before it counts the rest. */
const NOTE_PATHS_MAX = 5;

const DENIED = BUILD_DENIED_GLOBS.map(globToRegExp);

/** The entries of `touches` a build can't edit, each once, in order (AI-1253). */
export function deniedTouches(touches: readonly string[]): string[] {
  return [...new Set(touches)].filter((p) => DENIED.some((re) => re.test(p)));
}

/** Why auto-build skips a ticket that changes files a build can't edit. Nothing for Andy to do. */
export function deniedPathsNote(denied: readonly string[]): string {
  const shown = denied.slice(0, NOTE_PATHS_MAX).join(", ");
  const more = denied.length > NOTE_PATHS_MAX ? ` and ${denied.length - NOTE_PATHS_MAX} more` : "";
  return `Auto-build skips it: it changes files a build can't edit yet (${shown}${more}). It stays the agent's and builds once builds may edit them.`;
}

/**
 * Why auto-build skips this Ready ticket for its paths, or null (AI-1253): the board card and the
 * status line show it, so the wait is never silent. The same rule as `readySkip`'s `denied_paths`:
 * a worker pick on the ticket or its epic builds it anyway. Callers show it only for an agent's
 * ticket.
 */
export function deniedHold(
  ticket: Pick<Ticket, "stage" | "type" | "touches" | "overrides">,
  epic: Pick<Ticket, "overrides"> | null | undefined,
): string | null {
  if (ticket.stage !== "ready" || ticket.type === "epic") return null;
  if (effectiveOverrides(ticket, epic).assignee) return null;
  const denied = deniedTouches(ticket.touches);
  return denied.length > 0 ? deniedPathsNote(denied) : null;
}

/**
 * The note an older session route (AI-832) stored on a flag. Kept so `isSessionRouteFlag` still
 * knows such a flag; nothing writes it now (AI-1253).
 */
export const PROTECTED_ONLY_NOTE =
  "Every file it changes is on a protected path (workflows, infra, scripts, agent rules) that a build can't edit: a session must do it.";

/**
 * The Needs-you note an older kept-path route (AI-1035) stored. Kept so `isSessionRouteFlag` still
 * knows such a flag; nothing writes it now (AI-1253): a build edits owner-merge files since ADR-0413.
 */
export function keptPathsNote(kept: readonly string[]): string {
  const shown = kept.slice(0, NOTE_PATHS_MAX).join(", ");
  const more = kept.length > NOTE_PATHS_MAX ? ` and ${kept.length - NOTE_PATHS_MAX} more` : "";
  return `It changes owner-merge files a build can't edit. Do it in a session, or split that part into its own ticket; pick the agent as the worker to build the rest anyway. Owner-merge files: ${shown}${more}.`;
}

/** The start of a kept-paths note; the note may be cut at its cap, so match the start only. */
const KEPT_NOTE_START = keptPathsNote([]).split(" Owner-merge files:")[0] ?? "";

/**
 * Whether a ticket's flag is the old session route's own (AI-1192): a system `todo` with the
 * protected-only or kept-paths note. Any other flag is not.
 */
export function isSessionRouteFlag(ticket: Pick<Ticket, "needsAttention" | "needsYouReason">) {
  const r = ticket.needsYouReason;
  if (!ticket.needsAttention || r?.kind !== "system" || r.cause !== "todo") return false;
  return r.note.startsWith(PROTECTED_ONLY_NOTE) || r.note.startsWith(KEPT_NOTE_START);
}
