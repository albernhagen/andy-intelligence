import type {
  HandOff,
  HandOffDecision,
  NewQuestion,
  NewTicket,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { CHECK_LINE } from "../hand-checks";
import { HELD_LINE, heldPlan, releaseIfSettled, type HeldPlan } from "../held-hand-offs";
import { questionsReason, systemReasonOf } from "../needs-you-reason";
import { runHref, ticketHref } from "../workflow";
import { log } from "./shared";

/**
 * AI-989: what a build's hand-off steps file. Each step becomes its own follow-up ticket, linked
 * to the build's ticket (same parent epic, a link in its description):
 * - a step the platform can do lands in Ideas for Andy to promote (agent-made tickets never build
 *   on their own, so one build can't chain paid runs);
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
 * The step text is the agent's, untrusted: stored as ticket text only, never run.
 */

/** Follow-up tickets one run may file (ADR-0191: automatic writes are capped); the rest are listed. */
export const HAND_OFF_TICKETS_MAX = 3;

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
    "The build agent wrote this text; nothing runs it. Check it before acting on it.",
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

/**
 * Files the hand-off steps of a succeeded build (at most `HAND_OFF_TICKETS_MAX` tickets) and
 * returns the lines for the build's report comment: the tickets filed, then any steps over the
 * cap, written out so none is lost. Empty for no steps. Called once per run, after the run is
 * recorded (a replayed report stops before it), so it reads nothing to de-duplicate.
 */
export async function fileHandOffs(
  tracker: Pick<
    WorkTracker,
    "createTicket" | "askQuestion" | "updateTicket" | "getTicketByKey" | "addComment"
  >,
  source: Pick<Ticket, "projectId" | "key" | "parentId">,
  runId: string,
  handOffs: readonly HandOff[],
  at: Date,
): Promise<string> {
  if (handOffs.length === 0) return "";
  const filed = handOffs.slice(0, HAND_OFF_TICKETS_MAX);
  const over = handOffs.slice(HAND_OFF_TICKETS_MAX);
  const lines: string[] = [];
  const unfiled: HandOff[] = [];
  // One step's failed write never hides the tickets already filed or the steps after it.
  for (const h of filed) {
    try {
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
      lines.push(`- ${made.key}: ${made.title} (${where})`);
    } catch (err) {
      log("ERROR", "hand-off ticket not filed", { runId, error: String(err) });
      unfiled.push(h);
    }
  }
  const asText = (h: HandOff) => `- ${h.onlyAndy ? "Only you" : "Platform"}: ${h.step}`;
  const rest = over.map(asText);
  return [
    "",
    "",
    "Steps the build left over:",
    ...lines,
    ...(unfiled.length > 0
      ? ["", "Couldn't file these, so they are listed here:", ...unfiled.map(asText)]
      : []),
    ...(rest.length > 0
      ? [
          "",
          `Over the cap of ${HAND_OFF_TICKETS_MAX} tickets a build may file, so not filed:`,
          ...rest,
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
