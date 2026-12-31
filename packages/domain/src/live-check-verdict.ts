// What a live check's result does to its ticket (AI-1468, ADR-0733).
import {
  REFINE_REASON_MAX,
  type EventActor,
  type NewTicket,
  type Run,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { judgeLiveCheck, sameCriteria, type JudgedCriterion } from "./live-check";
import { runHref, ticketHref } from "./workflow";

/** Moves a ticket through the ticket service, so what waits on it wakes. */
export interface LiveCheckTickets {
  move(
    projectId: string,
    ticketId: string,
    to: Stage,
    actor: EventActor,
    opts?: { reason?: string | null },
  ): Promise<Ticket>;
}

type VerdictTracker = Pick<
  WorkTracker,
  "getTicket" | "listTickets" | "createTicket" | "updateTicket"
>;

/** Every live check bug ticket's title starts with it. */
export const LIVE_CHECK_BUG_PREFIX = "Live check found it wrong: ";
const TITLE_MAX = 180;

/** Untrusted text on one line, safe inside a code span. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").replaceAll("`", "'").trim();
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** One criterion's line: its result, the evidence line and a link to where that line is. */
function criterionLine(c: JudgedCriterion): string {
  if (!c.item) return `- **Not settled:** ${oneLine(c.text)}. Missing: ${oneLine(c.missing ?? "")}`;
  const source = oneLine(c.item.source);
  const where = c.item.link ? `[${source}](${c.item.link})` : source;
  const word = c.result === "proved" ? "Proved" : "Wrong";
  return `- **${word}:** ${oneLine(c.text)}. ${where}: \`${oneLine(c.quote ?? "")}\``;
}

const report = (lead: string, summary: string, criteria: readonly JudgedCriterion[]) =>
  [lead, criteria.map(criterionLine).join("\n"), `The task's own words: ${summary}`].join("\n\n");

/** The one bug a wrong live check files: every wrong criterion with the line that shows it. */
export function liveCheckBug(
  ticket: Pick<Ticket, "id" | "projectId" | "key" | "parentId">,
  runId: string,
  wrong: readonly JudgedCriterion[],
): NewTicket {
  return {
    type: "bug",
    title: clip(`${LIVE_CHECK_BUG_PREFIX}${oneLine(wrong[0]?.text ?? "")}`, TITLE_MAX),
    body: [
      `The live check [${ticket.key}](${ticketHref(ticket.projectId, ticket.key)}) read what really happened and found this wrong. [Its task](${runHref(ticket.projectId, runId)}).`,
      wrong.map(criterionLine).join("\n"),
      `Find the cause and fix it. ${ticket.key} runs again once this ticket is Done.`,
    ].join("\n\n"),
    acceptanceCriteria: wrong.map((c) => c.text),
    parentId: ticket.parentId,
    sourceTicketId: ticket.id,
  };
}

/** The bug this ticket's live check already filed and nobody started; one is enough. */
async function filedBug(tracker: VerdictTracker, ticket: Ticket): Promise<Ticket | null> {
  const backlog = await tracker.listTickets(ticket.projectId, { stage: "backlog" });
  return (
    backlog.find(
      (t) => t.sourceTicketId === ticket.id && t.title.startsWith(LIVE_CHECK_BUG_PREFIX),
    ) ?? null
  );
}

/**
 * A ticket the evidence can't settle goes back to Ideas saying what is missing, unflagged: it is
 * out of the dispatcher's reach, so it can't run again and again on the same evidence.
 */
export async function sendBackUnanswered(
  tracker: Pick<WorkTracker, "updateTicket">,
  ticket: Pick<Ticket, "id" | "projectId">,
  missing: string,
): Promise<void> {
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    {
      fields: {
        upNextRank: null,
        upNextAt: null,
        queuedStep: null,
        queuedAt: null,
        needsAttention: false,
        needsYouReason: null,
        sentBackReason: clip(
          `Live check, not enough evidence: ${oneLine(missing)}`,
          REFINE_REASON_MAX,
        ),
      },
      stage: { to: "backlog", forced: false, reason: "The live check needs more evidence" },
    },
    "system",
  );
}

/**
 * Applies a live check's result (AI-1468). Wrong: one bug ticket, which blocks this one, so the
 * check runs again after the fix. Every criterion proved: Done. Anything else: back to Ideas with
 * what is missing. The summary is the ticket's comment and stays on the ticket. Safe to replay: a
 * ticket that already moved on is left alone, and a bug already filed is reused.
 */
export async function applyLiveCheck(
  tracker: VerdictTracker,
  tickets: LiveCheckTickets,
  run: Pick<Run, "id" | "projectId" | "ticketId" | "prompt">,
  output: unknown,
): Promise<{ summary: string } | { error: string }> {
  const judged = judgeLiveCheck(run.prompt, output);
  if ("error" in judged) return judged;
  const ticket = run.ticketId ? await tracker.getTicket(run.projectId, run.ticketId) : null;
  if (!ticket) return { error: "the live check's ticket is gone" };
  const { summary, criteria } = judged;
  if (ticket.stage !== "in_progress" && ticket.stage !== "ready") {
    const lead = "Live check: the ticket moved while it ran, so nothing was changed.";
    return { summary: report(lead, summary, criteria) };
  }
  if (!sameCriteria(ticket, criteria)) {
    const why = "its acceptance criteria changed while the check ran, so it has to run again";
    await sendBackUnanswered(tracker, ticket, why);
    return { summary: report(`Live check, back to Ideas: ${why}.`, summary, criteria) };
  }
  const wrong = criteria.filter((c) => c.result === "wrong");
  if (wrong.length > 0) {
    const bug =
      (await filedBug(tracker, ticket)) ??
      (await tracker.createTicket(ticket.projectId, liveCheckBug(ticket, run.id, wrong), "system"));
    await tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      {
        fields: { blockedBy: [...new Set([...ticket.blockedBy, bug.key])] },
        ...(ticket.stage === "in_progress"
          ? {
              stage: { to: "ready" as const, forced: false, reason: `Live check: see ${bug.key}` },
            }
          : {}),
      },
      "system",
    );
    const link = `[${bug.key}](${ticketHref(bug.projectId, bug.key)})`;
    const lead = `Live check: wrong. Filed ${link}; this ticket waits for it, then runs again.`;
    return { summary: report(lead, summary, criteria) };
  }
  const unclear = criteria.filter((c) => c.result === "unclear");
  if (unclear.length > 0 || criteria.length === 0) {
    const missing = unclear.map((c) => c.missing).join("; ") || "it has no criteria";
    await sendBackUnanswered(tracker, ticket, missing);
    const lead = "Live check: not enough evidence, so the ticket is back in Ideas.";
    return { summary: report(lead, summary, criteria) };
  }
  // As a ticket finished without a PR moves (ADR-0351): through In review, one step at a time.
  for (const to of STEPS_TO_DONE[ticket.stage]) {
    await tickets.move(ticket.projectId, ticket.id, to, "system", {
      reason: "The live check proved every criterion",
    });
  }
  return { summary: report("Live check: every criterion proved.", summary, criteria) };
}

const STEPS_TO_DONE = {
  ready: ["in_progress", "ready_for_review", "done"],
  in_progress: ["ready_for_review", "done"],
} as const;
