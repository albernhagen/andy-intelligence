import type { Question, Ticket } from "@andy/contracts";
import type { NeedsYouGroup } from "./needs-you-group";
import { needsYouLine } from "./notify-email";

/**
 * Platform rollout rows in the Needs-you inbox (AI-1058). One platform change that fails in many
 * managed projects opens the same Needs-you ticket in each: "Platform GitHub settings not applied"
 * after an update PR merges, or "Manual update: <title>" for a manual update. The inbox, MCP
 * `list_needs_me` and the daily digest fold those tickets into one row per rollout that names each
 * project and why it waits. Pure: the rows come from the API's Needs-you read, which holds only
 * projects the viewer can read. Nothing is stored.
 */

/** The settings ticket's title (the API's `NEEDS_YOU_TITLE`) and its title before AI-689. */
const SETTINGS_TITLES: ReadonlySet<string> = new Set([
  "Platform GitHub settings not applied",
  // eslint-disable-next-line glossary/terms -- the old stored title, matched, never shown anew
  "Baseline GitHub settings not applied",
]);
const MANUAL_PREFIX = "Manual update: ";

/** Which rollout a ticket belongs to: `version` for the update PR's settings, else a manual update. */
export interface RolloutRef {
  kind: "version" | "manual_update";
  /** Same for every project's ticket of one rollout. */
  key: string;
  /** The row's title: the tickets' shared title. */
  title: string;
}

/** One project in a rollout row: its ticket and one plain line on why it waits. */
export interface RolloutProjectRow {
  projectId: string;
  ticketId: string;
  ticketKey: string | null;
  cause: string;
  /** The kind of ask its own card is, where its project's inbox lists it. */
  group: NeedsYouGroup;
}

/** A rollout row: the tickets of one platform change, one per project that needs Andy. */
export interface InboxRollout extends RolloutRef {
  projects: RolloutProjectRow[];
}

/** The rollout a ticket's Needs-you row belongs to, or null when it isn't a platform update's. */
export function rolloutOf(ticket: Pick<Ticket, "title"> | undefined): RolloutRef | null {
  if (typeof ticket?.title !== "string") return null;
  if (SETTINGS_TITLES.has(ticket.title))
    return {
      kind: "version",
      key: "version:settings",
      title: "Platform GitHub settings not applied",
    };
  if (ticket.title.startsWith(MANUAL_PREFIX) && ticket.title.length > MANUAL_PREFIX.length)
    return { kind: "manual_update", key: `manual_update:${ticket.title}`, title: ticket.title };
  return null;
}

/** One project's line in a rollout row: its first open question, or why it waits. */
export function rolloutProject(card: {
  projectId: string;
  ticketId: string;
  ticket: Ticket | undefined;
  questions: readonly Question[];
  group: NeedsYouGroup;
}): RolloutProjectRow {
  return {
    projectId: card.projectId,
    ticketId: card.ticketId,
    ticketKey: card.ticket?.key ?? null,
    cause: needsYouLine(card.questions, card.ticket),
    group: card.group,
  };
}
