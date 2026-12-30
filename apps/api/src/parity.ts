/**
 * Web UI and MCP parity registry (AI-300, epic AI-285; inventory:
 * `docs/architecture/ui-mcp-parity.md`). One entry per user action: the signed-in `/api` routes
 * the web calls and the MCP tools Claude calls for it. `parity.test.ts` fails when a route or a
 * tool is in no entry, when an entry names one that doesn't exist, or when an entry with only one
 * side gives no reason. Routes are `METHOD path` as Hono registers them (`:param`).
 *
 * The entries live in one file per area under `parity/` (AI-1396), so builds that add routes or
 * tools in different areas don't edit the same file; this file only joins them. Adding a route or
 * a tool? Add it to its action in its area's file, or add the action there (a new area: a new
 * file, joined below). Only one side on purpose? Say why in `oneSide`. Not built yet? Name the
 * open ticket in `pending`.
 *
 * Which actions need both sides (ADR-0148): those Andy does from Claude (tickets, questions,
 * plans, milestones, runs). A web-only action must be on `WEB_ONLY_ALLOWED` (settings, or a flow
 * that needs a browser or returns a secret), and its routes may not touch those areas.
 */

import { INBOX_PARITY } from "./parity/inbox";
import { INSIGHTS_PARITY } from "./parity/insights";
import { ONE_SIDE_PARITY } from "./parity/one-side";
import { PLANNING_PARITY } from "./parity/planning";
import { PROJECT_PARITY } from "./parity/projects";
import { RELEASE_PARITY } from "./parity/releases";
import { SECTION_PARITY } from "./parity/sections";
import { SETTINGS_PARITY } from "./parity/settings";
import { SPEND_PARITY } from "./parity/spend";
import { TICKET_PARITY } from "./parity/tickets";
import type { ParityEntry } from "./parity/types";

export type { ParityEntry } from "./parity/types";

export const PARITY: readonly ParityEntry[] = [
  ...INBOX_PARITY,
  ...TICKET_PARITY,
  ...PLANNING_PARITY,
  ...SECTION_PARITY,
  ...INSIGHTS_PARITY,
  ...PROJECT_PARITY,
  ...SETTINGS_PARITY,
  ...SPEND_PARITY,
  ...RELEASE_PARITY,
  ...ONE_SIDE_PARITY,
];

/**
 * Web-only actions allowed without an MCP tool (ADR-0148): settings may be web-only for new work,
 * plus flows that need a browser or return a secret. Existing MCP tools stay. Adding a web-only
 * action means adding its name here; a ticket, question, plan, milestone or run action can't be.
 */
export const WEB_ONLY_ALLOWED: ReadonlySet<string> = new Set([
  "OAuth consent",
  "GitHub App setup",
  "Phone notifications on this device (AI-792)",
]);

/**
 * Routes in the areas Andy works in from Claude; an action touching one always needs a tool.
 * Matched by path segment, singular or plural, and any `plan-…` segment (`plan-project`). Best
 * effort: the allow-list stays the main control, and review checks a name added to it.
 */
export const CLAUDE_AREA_ROUTE =
  /\/(tickets?|questions?|needs-you|plans?|plan-[a-z-]+|project-plans|milestones?|runs?|agent-tasks?|epics?|roadmap)(\/|$)/;

/** What breaks the ADR-0148 rule: web-only actions off the allow-list or in a Claude area. */
export function webOnlyViolations(
  entries: readonly ParityEntry[],
  allowed: ReadonlySet<string> = WEB_ONLY_ALLOWED,
): string[] {
  const violations: string[] = [];
  for (const e of entries) {
    if (e.routes.length === 0 || e.tools.length > 0) continue;
    if (!allowed.has(e.action)) {
      violations.push(`${e.action}: web only but not on WEB_ONLY_ALLOWED`);
    }
    const inArea = e.routes.filter((r) => CLAUDE_AREA_ROUTE.test(r.split(" ")[1] ?? ""));
    if (inArea.length > 0) {
      violations.push(`${e.action}: needs an MCP tool (${inArea.join(", ")})`);
    }
  }
  return violations;
}
