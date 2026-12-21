import type { Ticket } from "@andy/contracts";
import { milestoneEpics } from "./milestones";

/**
 * AI-817: what the milestone's other open epics already cover, so planning never drafts the same
 * work twice. Auto-plan skips an epic they cover whole (`coveringEpics`); the drafting step reads
 * them (`openMilestoneEpics`) to draft only the uncovered part and name the epic it extends.
 */

type EpicTicket = Pick<
  Ticket,
  | "id"
  | "key"
  | "title"
  | "type"
  | "outcome"
  | "parentId"
  | "milestoneId"
  | "stage"
  | "archived"
  | "acceptanceCriteria"
>;

/** Open epics and tickets per epic the drafting step's data holds at most (ADR-0191). */
const MILESTONE_EPICS_MAX = 10;
const MILESTONE_EPIC_TICKETS_MAX = 30;

const live = (t: Pick<Ticket, "archived" | "stage">) => !t.archived && t.stage !== "cancelled";

/** The milestone's other open top-level epics (not Done), each with its live tickets. */
export function openMilestoneEpics<T extends EpicTicket>(
  tickets: readonly T[],
  milestoneId: string,
  exceptEpicId: string,
): { epic: T; tickets: T[] }[] {
  return milestoneEpics(tickets, milestoneId)
    .filter((e) => e.id !== exceptEpicId && e.stage !== "done")
    .map((epic) => ({ epic, tickets: tickets.filter((t) => t.parentId === epic.id && live(t)) }));
}

/** For the drafting step's data: the milestone's other open epics and their tickets, capped. */
export function milestoneEpicsData(
  tickets: readonly EpicTicket[],
  milestoneId: string,
  exceptEpicId: string,
) {
  return openMilestoneEpics(tickets, milestoneId, exceptEpicId)
    .slice(0, MILESTONE_EPICS_MAX)
    .map((o) => ({
      key: o.epic.key,
      title: o.epic.title,
      outcome: o.epic.outcome,
      doneWhen: o.epic.acceptanceCriteria,
      tickets: o.tickets
        .slice(0, MILESTONE_EPIC_TICKETS_MAX)
        .map((t) => ({ key: t.key, title: t.title, stage: t.stage })),
    }));
}

/** The words of a line: lower case, letters and digits only. */
const words = (line: string) => new Set(line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** A line shorter than this is never covered: "Settings page" fits inside too many lines. */
const MIN_COVERED_WORDS = 3;

/**
 * Whether `line` says the same as `existing`: each of its words is in it, and it holds at least
 * two thirds of `existing`'s words, so a short line inside a longer, different one doesn't count.
 */
const saysTheSame = (line: Set<string>, existing: Set<string>) =>
  line.size >= MIN_COVERED_WORDS &&
  line.size * 3 >= existing.size * 2 &&
  [...line].every((w) => existing.has(w));

/**
 * The keys of the open epics in the epic's milestone that already cover every Done-when line of
 * it, or null when any line is new (or it has none, or no milestone). A line is covered when one
 * Done-when line of an open epic that has tickets, or an acceptance criterion of one of its
 * tickets, says the same (`saysTheSame`). An epic with no tickets yet covers nothing: its own draft may
 * still change.
 */
export function coveringEpics(epic: EpicTicket, tickets: readonly EpicTicket[]): string[] | null {
  if (!epic.milestoneId || epic.acceptanceCriteria.length === 0) return null;
  const sources = openMilestoneEpics(tickets, epic.milestoneId, epic.id)
    .filter((o) => o.tickets.length > 0)
    .map((o) => ({
      key: o.epic.key,
      lines: [o.epic, ...o.tickets].flatMap((t) => t.acceptanceCriteria).map(words),
    }));
  const by = new Set<string>();
  for (const line of epic.acceptanceCriteria.map(words)) {
    if (line.size === 0) continue;
    const source = sources.find((s) => s.lines.some((l) => saysTheSame(line, l)));
    if (!source) return null;
    by.add(source.key);
  }
  return by.size > 0 ? [...by] : null;
}
