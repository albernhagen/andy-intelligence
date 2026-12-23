import type { Question, Ticket } from "@andy/contracts";
import { adviceLine, needsYouAdvice } from "./needs-you-reason";

/**
 * Needs-you rows by platform rollout (AI-1058): a platform update's Needs-you tickets in every
 * project fold into one inbox row per rollout, so ten projects failing the same update are one
 * row, not ten. Pure and read from the ticket title alone: nothing is stored.
 * - The platform files version rollout: the one "Platform GitHub settings not applied" ticket a
 *   project gets when an update PR's settings can't be applied (`settings-rollout.ts` opens it).
 * - A manual update rollout: the "Manual update: <title>" ticket each project gets for one
 *   platform manual update (`catchUpTicket`), keyed by that title.
 */

/**
 * The ticket a failed platform settings write opens, one per project whatever the release
 * (`NEEDS_YOU_TITLE` in the API's `settings-rollout.ts`; its test checks they match).
 */
const SETTINGS_TICKET_TITLE = "Platform GitHub settings not applied";
/** The same ticket's title before AI-689: still that project's one ticket. */
// eslint-disable-next-line glossary/terms -- the old stored title, matched, never shown anew
const LEGACY_SETTINGS_TICKET_TITLE = "Baseline GitHub settings not applied";

const MANUAL_UPDATE_PREFIX = "Manual update: ";
/** The manual update title before AI-692. */
// eslint-disable-next-line glossary/terms -- the old stored title, matched, never shown anew
const LEGACY_MANUAL_UPDATE_PREFIX = "Catch up: ";

/** Which rollout a row belongs to: the kinds match the rollout view's (`BaselineRollout`). */
export interface RolloutRef {
  kind: "version" | "manual_update";
  /** Same key, same row: "platform-files", or the manual update's title. */
  key: string;
  /** The row's heading. */
  title: string;
}

/** The rollout a ticket's Needs-you row folds into, or null for any other ticket. */
export function rolloutOf(ticket: Partial<Pick<Ticket, "title">> | undefined): RolloutRef | null {
  // A partial ticket (a test double, an old read) may have no title: it is in no rollout.
  const title = ticket?.title?.trim();
  if (!title) return null;
  if (title === SETTINGS_TICKET_TITLE || title === LEGACY_SETTINGS_TICKET_TITLE)
    return { kind: "version", key: "platform-files", title: "Platform files update" };
  for (const prefix of [MANUAL_UPDATE_PREFIX, LEGACY_MANUAL_UPDATE_PREFIX]) {
    if (!title.startsWith(prefix)) continue;
    const name = title.slice(prefix.length).trim();
    if (name) return { kind: "manual_update", key: name, title: `${MANUAL_UPDATE_PREFIX}${name}` };
  }
  return null;
}

/** One key per rollout, for grouping rows. */
export const rolloutId = (r: RolloutRef) => `${r.kind}:${r.key}`;

/** One project's place on a rollout row: its ticket and why it needs Andy. */
export interface RolloutMember {
  projectId: string;
  ticketId: string;
  /** Null when the API listed a question without its ticket. */
  ticketKey: string | null;
  /** "2 open questions", or the flag's reason on one line (`adviceLine`). Untrusted text. */
  cause: string;
}

/** Why one project's ticket on a rollout row needs Andy, on one line. */
export function rolloutCause(
  ticket: Parameters<typeof needsYouAdvice>[0] | undefined,
  questions: readonly Question[],
): string {
  if (questions.length > 0)
    return `${questions.length} open ${questions.length === 1 ? "question" : "questions"}`;
  const advice = ticket ? needsYouAdvice(ticket) : null;
  return advice ? adviceLine(advice) : "Waiting for you: open the ticket to see why.";
}

/** A rollout row as MCP `list_needs_me` returns it: each project's ticket key and cause. */
export const rolloutView = (r: RolloutRef & { projects: readonly RolloutMember[] }) => ({
  kind: r.kind,
  title: r.title,
  projects: r.projects.map((p) => ({
    projectId: p.projectId,
    ticket: p.ticketKey,
    cause: p.cause,
  })),
});

/** A rollout row's line: each project's ticket and cause, "ACME-4: <cause>; ZED-9: <cause>". */
export function rolloutLine(members: readonly RolloutMember[]): string {
  return members.map((m) => `${m.ticketKey ?? "a ticket"}: ${m.cause}`).join("; ");
}
