import {
  cleanTouches,
  isTouchPath,
  stripTouchNote,
  type Assumption,
  type Ticket,
} from "@andy/contracts";

export type DorInput = Pick<
  Ticket,
  "type" | "body" | "acceptanceCriteria" | "size" | "sizeReason"
> &
  Partial<Pick<Ticket, "refineAssumptions" | "touches">>;

/**
 * A held gap (AI-75, ADR-0087): one that should have been a question, but a question cap turned it
 * into an assumption, and a wrong guess is costly. It keeps the ticket out of Ready until it is
 * asked (`promoted`) or Andy accepts it (`accepted`). Cheap-to-reverse demoted gaps never hold.
 */
export function isHeld(a: Pick<Assumption, "status" | "demotedBy" | "cost">): boolean {
  return a.status === "assumed" && a.demotedBy !== null && a.cost !== "reversible";
}

export function heldGaps<A extends Pick<Assumption, "status" | "demotedBy" | "cost">>(ticket: {
  refineAssumptions?: readonly A[];
}): A[] {
  return (ticket.refineAssumptions ?? []).filter(isHeld);
}

/**
 * Plain words for the cap that held gaps (ADR-0087): the daily cap when any gap waits on it.
 * The Needs-you box and refine's notice name it; the status line doesn't (AI-1008).
 */
export function capWords(gaps: readonly Pick<Assumption, "demotedBy">[]): string {
  return gaps.some((a) => a.demotedBy === "daily_cap")
    ? "the project's daily question cap"
    : "the limit of questions per ticket";
}

export interface DorResult {
  met: boolean;
  /** Human-readable gaps, empty when met. */
  missing: string[];
}

/** EARS form, any subject (ADR-0058): "WHEN … the API shall …", "IF … THEN the system shall …". */
const EARS = /\S\s+shall\s+\S/i;

/** Whether one acceptance criterion is in EARS form (the feature check below). */
export const isEars = (criterion: string): boolean => EARS.test(criterion);

/** The EARS form in plain words, for copy Andy reads (AI-1008: never the word EARS). */
const EARS_PLAIN = 'written as "When ... the system shall ..."';

/**
 * "1 question", "2 questions" (AI-1008: never "question(s)"). `many` for an irregular plural
 * ("criteria"); otherwise an "s" is added.
 */
export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Definition of Ready (ARCHITECTURE §4.2, per type from ADR-0058: Ticket model). Every type
 * needs an intent, no open questions and no held gaps (`isHeld`); an epic needs nothing else. Features, bugs and chores
 * also need a size with its reason; then:
 * - feature: at least one criterion, each in EARS form;
 * - bug: at least one criterion stating the expected behaviour (any wording);
 * - chore: a "done when" checklist (any wording).
 * A ticket with no type yet gets the shared checks plus "type". Tier is not checked: it is
 * derived from size (`tierFor`). Risk and confidence are optional and never checked. Dependencies
 * and other assumptions can't be checked mechanically; refinement owns them.
 */
export function checkDor(ticket: DorInput, openQuestions: number): DorResult {
  const missing: string[] = [];
  if (ticket.type === null) missing.push("type");
  if (ticket.body.trim() === "") {
    missing.push(
      ticket.type === "bug"
        ? "steps to reproduce and actual behaviour in the body"
        : "problem/intent in the body",
    );
  }
  if (openQuestions > 0) missing.push(`${countOf(openQuestions, "open question")} answered`);
  const held = heldGaps(ticket).length;
  if (held > 0) missing.push(`${countOf(held, "held question")} asked or accepted`);
  if (ticket.type === "epic") return result(missing);

  const criteria = ticket.acceptanceCriteria.filter((c) => c.trim() !== "");
  if (ticket.type === "feature") {
    if (criteria.length === 0) missing.push("acceptance criteria");
    const notEars = criteria.filter((c) => !isEars(c)).length;
    if (notEars > 0) {
      // AI-1008: plain words, not the name of the form.
      missing.push(
        `${countOf(notEars, "acceptance criterion", "acceptance criteria")} ${EARS_PLAIN}`,
      );
    }
  }
  if (ticket.type === "bug" && criteria.length === 0) {
    missing.push("expected behaviour as an acceptance criterion");
  }
  if (ticket.type === "chore" && criteria.length === 0) missing.push('"done when" checklist');
  // A spike's body is its question and its size the timebox (AI-99); criteria say what to answer.
  if (ticket.type === "spike" && criteria.length === 0) {
    missing.push("what the findings must answer, as acceptance criteria");
  }
  // AI-1131: prose in touches keeps dispatch from matching the entry against other builds. A
  // trailing note is stripped first, as dispatch and the input guard do, so a stored
  // "apps/api/** (note)" is met; a plain prose entry is a gap until edited (edit strips or refuses).
  for (const entry of ticket.touches ?? []) {
    if (!isTouchPath(stripTouchNote(entry)))
      missing.push(`touches entry "${entry.slice(0, 80)}" as a path or glob`);
  }
  if (ticket.size === null) missing.push("size");
  if (!ticket.sizeReason?.trim()) missing.push("size justification");
  return result(missing);
}

/**
 * The Ready checklist as a build start reads it (AI-1131): the same as `checkDor`, except that a
 * stored touches entry that is not a path is not a gap. The input guard refuses new prose, so only
 * tickets stored before it hold such entries; they keep building as they did, and dispatch skips the
 * prose when it compares touches (a list of only prose overlaps every build, as before). The ticket's
 * own checklist (`checkDor`) still lists the entry, so Andy sees it there and an edit clears it.
 */
export function checkDorToBuild(ticket: DorInput, openQuestions: number): DorResult {
  return checkDor({ ...ticket, touches: cleanTouches(ticket.touches ?? []) }, openQuestions);
}

function result(missing: string[]): DorResult {
  return { met: missing.length === 0, missing };
}
