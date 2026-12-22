import type { HandOff, NewTicket, Ticket, WorkTracker } from "@andy/contracts";
import { systemReasonOf } from "../needs-you-reason";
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

/** The follow-up ticket for one hand-off step. */
export function handOffTicket(
  source: Pick<Ticket, "projectId" | "key" | "parentId">,
  runId: string,
  handOff: HandOff,
  at: Date,
): NewTicket {
  const link = `[${source.key}](${ticketHref(source.projectId, source.key)})`;
  const run = `[its build task](${runHref(source.projectId, runId)})`;
  const owner = handOff.onlyAndy
    ? "It says only you can do this step, so it is yours: do it, then move this ticket to Done."
    : "It says a later agent task can do this step. Move it to Up next to have it built, or drop it.";
  const body = [
    `${run} for ${link} ended with a step it couldn't do in its run. ${owner}`,
    `**Step:** ${handOff.step}`,
    ...(handOff.why ? [`**Why it was left over:** ${handOff.why}`] : []),
    "The build agent wrote this text; nothing runs it. Check it before acting on it.",
  ].join("\n\n");
  const base: NewTicket = {
    title: titleOf(handOff.step),
    type: "chore",
    parentId: source.parentId ?? null,
    body,
  };
  if (!handOff.onlyAndy) return base;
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
  tracker: Pick<WorkTracker, "createTicket">,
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
      const made = await tracker.createTicket(
        source.projectId,
        handOffTicket(source, runId, h, at),
        "system",
      );
      lines.push(
        `- ${made.key}: ${made.title} (${h.onlyAndy ? "yours, in Needs you" : "in Ideas"})`,
      );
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
