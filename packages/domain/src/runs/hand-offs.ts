import type {
  HandOff,
  HandOffDecision,
  NewQuestion,
  NewTicket,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { WorkTrackerError } from "@andy/contracts";
import { CHECK_LINE } from "../hand-checks";
import { HELD_LINE, heldPlan, releaseIfSettled, type HeldPlan } from "../held-hand-offs";
import { questionsReason, systemReasonOf } from "../needs-you-reason";
import { runHref, ticketHref } from "../workflow";
import { log } from "./shared";

/**
 * AI-989: what a build's hand-off steps file. Each step becomes its own follow-up ticket, linked
 * to the build's ticket (same parent epic, a link in its description):
 * - a step the platform can do lands in Ideas for Andy to promote (agent-made tickets never build
 *   on their own, so one build can't chain paid runs). When an open hand-off ticket in the project
 *   already has the same step, the build is added to that ticket instead (AI-1557);
 * - a step only Andy can do is assigned to him and flagged "A step for you" (`todo`): the step is
 *   the plan, and moving the ticket to Done settles it. A separate ticket, not a flag on the
 *   build's ticket: a ticket holds one Needs-you flag, and the build's may already wait on Andy's
 *   merge (`merge_hold`).
 * - a step only Andy can do that is a decision (AI-1221) is asked as an open question on its
 *   ticket instead: the question, options that each build or close the ticket, and the build's
 *   recommendation, so the inbox's Take recommended covers it. A question the tracker refuses
 *   falls back to "A step for you".
 * - a step only Andy can do that waits for open tickets (AI-1286, `held-hand-offs.ts`) is filed
 *   blocked by them and unflagged, under their epic; it is flagged once they are all closed.
 * - a step only Andy can do that only tries what already works (AI-1511, `check`) says so in its
 *   body (`CHECK_LINE`), so the inbox folds it with the project's others (`hand-checks.ts`).
 * A check the build couldn't run is not a hand-off (AI-1557): `unrun-checks.ts`.
 * The step text is the agent's, untrusted: stored as ticket text only, never run.
 */

/** Follow-up tickets one run may file (ADR-0191: automatic writes are capped); the rest are listed. */
export const HAND_OFF_TICKETS_MAX = 3;

/** Builds named on one ticket that several left the same work on; later ones only comment. */
const BUILDS_LISTED_MAX = 20;
const BUILD_LINE = "- Build of ";

/** The build whose leftovers are filed: its ticket, its run and the PR it opened. */
export interface LeftBy {
  source: Pick<Ticket, "projectId" | "key" | "parentId">;
  runId: string;
  pullRequest: string | null;
}

export const CLOSED = new Set<Ticket["stage"]>(["done", "cancelled"]);

/** The line that names a build on a ticket several builds share. */
export function buildLine({ source, runId, pullRequest }: LeftBy): string {
  const ticket = `[${source.key}](${ticketHref(source.projectId, source.key)})`;
  const task = `[its build task](${runHref(source.projectId, runId)})`;
  return `${BUILD_LINE}${ticket}: ${pullRequest ? `${pullRequest}, ` : ""}${task}`;
}

/** Adds the build to an open ticket's list, read fresh so two builds at once both land on it. */
export async function addBuild(
  tracker: Pick<WorkTracker, "getTicket" | "updateTicket">,
  ticket: Pick<Ticket, "projectId" | "id">,
  build: LeftBy,
): Promise<void> {
  for (let tries = 1; ; tries++) {
    const now = await tracker.getTicket(ticket.projectId, ticket.id);
    if (!now) return;
    const listed = now.body.split("\n").filter((l) => l.startsWith(BUILD_LINE)).length;
    if (listed >= BUILDS_LISTED_MAX) return;
    const before = listed > 0 ? "\n" : "\n\n**Also left over by:**\n\n";
    const body = `${now.body.trimEnd()}${before}${buildLine(build)}`;
    try {
      await tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { body }, ifUpdatedAt: now.updatedAt },
        "system",
      );
      return;
    } catch (err) {
      const moved = err instanceof WorkTrackerError && err.code === "conflict";
      if (!moved || tries === 3) throw err;
    }
  }
}

/** Ends every hand-off ticket's body; with its step line, what tells one from other tickets. */
const AGENT_TEXT =
  "The build agent wrote this text; nothing runs it. Check it before acting on it.";
const STEP_LINE = /^\*\*Step:\*\* (.+)$/m;

/** A step in a form two ways of writing it share: case, spaces, code marks and end dots dropped. */
const sameStep = (step: string) =>
  step
    .toLowerCase()
    .replace(/[`*"']/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.\s]+$/, "");

/** The open hand-off ticket in `tickets` that already asks for `step`. */
function openTwin(tickets: readonly Ticket[], step: string, sourceKey: string): Ticket | undefined {
  return tickets.find((t) => {
    // A step the build of its own hand-off ticket left over would close with that ticket.
    if (t.key === sourceKey) return false;
    if (t.archived || CLOSED.has(t.stage) || !t.body.includes(AGENT_TEXT)) return false;
    const filed = STEP_LINE.exec(t.body)?.[1];
    return filed !== undefined && sameStep(filed) === sameStep(step);
  });
}

/** Title length before the step is cut (the step stays whole in the body). */
const TITLE_MAX = 90;

function titleOf(step: string): string {
  const line = step.replace(/[.\s]+$/, "");
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

/** Said where a leftover decision has no recommendation, so Andy knows none was left out. */
export const NO_RECOMMENDATION =
  "No recommendation: the build couldn't pick one, so this waits for your answer.";

const EFFECT_WORDS = {
  build: "sends this ticket to Up next to be built",
  close: "moves this ticket to Done",
} as const;

/**
 * The open question a leftover decision asks on its ticket. No cost rating: Autopilot leaves it to
 * Andy (AI-1221, accepted answer: it never starts a paid run from an agent-made ticket); only his
 * answer or his Take recommended settles it.
 */
export function decisionQuestion(decision: HandOffDecision): NewQuestion {
  const { recommendation } = decision;
  const context = [decision.context, ...(recommendation ? [] : [NO_RECOMMENDATION])]
    .filter((line) => line !== "")
    .join("\n\n");
  return {
    text: decision.question,
    options: decision.options.map((o) => o.label),
    suggestedAnswer: recommendation?.answer ?? null,
    context,
    choices: decision.options.map((o) => ({
      label: o.label,
      consequence: `${o.consequence} (Picking it ${EFFECT_WORDS[o.effect]}.)`,
      effect: o.effect,
    })),
    recommendation,
    cost: null,
  };
}

/** The follow-up ticket for one hand-off step; `held` when it waits for open tickets. */
export function handOffTicket(
  source: Pick<Ticket, "projectId" | "key" | "parentId">,
  runId: string,
  handOff: HandOff,
  at: Date,
  held: HeldPlan | null = null,
): NewTicket {
  const link = `[${source.key}](${ticketHref(source.projectId, source.key)})`;
  const run = `[its build task](${runHref(source.projectId, runId)})`;
  const owner = handOff.decision
    ? "It says only you can make this decision: answer its question. Each option says whether it builds this ticket or closes it."
    : handOff.onlyAndy
      ? "It says only you can do this step, so it is yours: do it, then move this ticket to Done."
      : "It says a later agent task can do this step. Move it to Up next, or drop it: refine then sends it to a build, or to a live check when it asks what really happened.";
  const body = [
    `${run} for ${link} ended with a step it couldn't do in its run. ${owner}`,
    `**Step:** ${handOff.step}`,
    ...(handOff.why ? [`**Why it was left over:** ${handOff.why}`] : []),
    ...(held ? [HELD_LINE] : []),
    // AI-1511: the inbox lists it with the project's other hand checks, in one row.
    ...(handOff.onlyAndy && handOff.check && !handOff.decision ? [CHECK_LINE] : []),
    AGENT_TEXT,
  ].join("\n\n");
  const base: NewTicket = {
    title: titleOf(handOff.step),
    type: "chore",
    parentId: source.parentId ?? null,
    body,
  };
  if (!handOff.onlyAndy) return base;
  if (held && !handOff.decision) {
    return {
      ...base,
      parentId: held.parentId,
      blockedBy: held.blockedBy,
      overrides: { assignee: "me" },
    };
  }
  // A decision's flag is its question, asked right after the ticket is made.
  if (handOff.decision) {
    return {
      ...base,
      overrides: { assignee: "me" },
      needsAttention: true,
      needsYouReason: questionsReason(at),
    };
  }
  return {
    ...base,
    overrides: { assignee: "me" },
    needsAttention: true,
    needsYouReason: systemReasonOf(
      "todo",
      `A step the build of ${source.key} left for you: ${handOff.step}`,
      at,
    ),
  };
}

type HandOffTracker = Pick<
  WorkTracker,
  | "createTicket"
  | "askQuestion"
  | "updateTicket"
  | "getTicket"
  | "getTicketByKey"
  | "addComment"
  | "listTickets"
>;

/** The project's tickets when a platform step may match one; none when the read fails. */
async function ticketsToMatch(
  tracker: HandOffTracker,
  { source, runId }: LeftBy,
  handOffs: readonly HandOff[],
): Promise<Ticket[]> {
  if (handOffs.every((h) => h.onlyAndy)) return [];
  try {
    return await tracker.listTickets(source.projectId, { archived: false });
  } catch (err) {
    // A possible repeat beats a lost step.
    log("WARNING", "hand-offs not compared with open tickets", { runId, error: String(err) });
    return [];
  }
}

/** Files one step as its own ticket; returns its line for the report comment. */
async function fileStep(
  tracker: HandOffTracker,
  { source, runId }: LeftBy,
  h: HandOff,
  at: Date,
): Promise<string> {
  const held = await heldPlan(tracker, source.projectId, h);
  const made = await tracker.createTicket(
    source.projectId,
    handOffTicket(source, runId, h, at, held),
    "system",
  );
  const asked = h.decision ? await askDecision(tracker, made, h, at) : false;
  const released = held ? await releaseIfSettled(tracker, made, at) : false;
  const where = !h.onlyAndy
    ? "in Ideas"
    : asked
      ? "a question for you"
      : held && !released
        ? `yours, held until ${held.blockedBy.join(", ")} ${held.blockedBy.length > 1 ? "are" : "is"} Done`
        : "yours, in Needs you";
  return `- ${made.key}: ${made.title} (${where})`;
}

/**
 * Files the hand-off steps of a succeeded build and returns the lines for the build's report
 * comment. A platform step an open hand-off ticket already has adds the build to that ticket
 * (AI-1557); the rest become at most `HAND_OFF_TICKETS_MAX` tickets, and any step over the cap is
 * written out so none is lost. Empty for no steps. Called once per run, after the run is recorded
 * (a replayed report stops before it).
 */
export async function fileHandOffs(
  tracker: HandOffTracker,
  build: LeftBy,
  handOffs: readonly HandOff[],
  at: Date,
): Promise<string> {
  if (handOffs.length === 0) return "";
  const open = await ticketsToMatch(tracker, build, handOffs);
  const lines: string[] = [];
  const unfiled: HandOff[] = [];
  const over: HandOff[] = [];
  let tried = 0;
  // One step's failed write never hides the tickets already filed or the steps after it.
  for (const h of handOffs) {
    const twin = h.onlyAndy ? undefined : openTwin(open, h.step, build.source.key);
    if (!twin && tried >= HAND_OFF_TICKETS_MAX) {
      over.push(h);
      continue;
    }
    try {
      if (twin) {
        await addBuild(tracker, twin, build);
        lines.push(`- ${twin.key}: ${twin.title} (already open: added to it)`);
      } else {
        tried += 1;
        lines.push(await fileStep(tracker, build, h, at));
      }
    } catch (err) {
      log("ERROR", "hand-off ticket not filed", { runId: build.runId, error: String(err) });
      unfiled.push(h);
    }
  }
  const asText = (h: HandOff) => `- ${h.onlyAndy ? "Only you" : "Platform"}: ${h.step}`;
  return [
    "",
    "",
    "Steps the build left over:",
    ...lines,
    ...(unfiled.length > 0
      ? ["", "Couldn't file these, so they are listed here:", ...unfiled.map(asText)]
      : []),
    ...(over.length > 0
      ? [
          "",
          `Over the cap of ${HAND_OFF_TICKETS_MAX} tickets a build may file, so not filed:`,
          ...over.map(asText),
        ]
      : []),
  ].join("\n");
}

/**
 * Asks a leftover decision's question on its new ticket. When the tracker refuses it, the ticket
 * gets the plain "A step for you" flag instead, so it never sits flagged for a question it lacks.
 * Returns whether the question was asked.
 */
async function askDecision(
  tracker: Pick<WorkTracker, "askQuestion" | "updateTicket">,
  made: Ticket,
  handOff: HandOff,
  at: Date,
): Promise<boolean> {
  if (!handOff.decision) return false;
  try {
    await tracker.askQuestion(
      made.projectId,
      made.id,
      decisionQuestion(handOff.decision),
      "system",
    );
    return true;
  } catch (err) {
    log("ERROR", "hand-off decision not asked", { ticket: made.key, error: String(err) });
    await tracker.updateTicket(
      made.projectId,
      made.id,
      {
        fields: {
          needsYouReason: systemReasonOf(
            "todo",
            `A decision a build left for you: ${handOff.step}`,
            at,
          ),
        },
      },
      "system",
    );
    return false;
  }
}
