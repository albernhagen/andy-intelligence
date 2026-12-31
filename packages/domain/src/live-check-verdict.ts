// What a live check's result does to its ticket (AI-1468, ADR-0733).
import {
  REFINE_REASON_MAX,
  type EventActor,
  type NewTicket,
  type Run,
  type Stage,
  type Ticket,
  type WorkTracker,
  compareRanks,
} from "@andy/contracts";
import { judgeLiveCheck, sameCriteria, type JudgedCriterion } from "./live-check";
import { flagForAndy } from "./needs-you-reason";
import { rankBetween } from "./ranks";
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
  "getProject" | "getTicket" | "listTickets" | "createTicket" | "updateTicket" | "addComment"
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

/** The bugs this ticket's live checks filed, in any stage, oldest first. */
async function filedBugs(tracker: VerdictTracker, ticket: Ticket): Promise<Ticket[]> {
  return (await tracker.listTickets(ticket.projectId))
    .filter((t) => t.sourceTicketId === ticket.id && t.title.startsWith(LIVE_CHECK_BUG_PREFIX))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const isClosed = (t: Ticket) => t.stage === "done" || t.stage === "cancelled" || t.archived;

/** Whether `bug` was filed for this criterion: in its criteria, or in its text if those were edited. */
const lists = (bug: Ticket, c: JudgedCriterion) =>
  bug.acceptanceCriteria.some((own) => oneLine(own) === oneLine(c.text)) ||
  bug.body.includes(`- **Wrong:** ${oneLine(c.text)}. `);

/**
 * Wrong again though the bug it filed is closed: what it reads may be from before the fix (a PR
 * that merged without the commit stays that way), and another bug would repeat the first. Refine
 * looks for newer evidence instead; `MAX_LIVE_CHECK_RUNS_PER_TICKET` ends the round. With
 * auto-refine off nothing would pick it up, so Andy is asked.
 */
async function sendToRefine(
  tracker: VerdictTracker,
  ticket: Ticket,
  bug: Ticket,
  now: Date,
): Promise<void> {
  const why = `Live check, wrong again though ${bug.key} is closed: read what happened after that fix, not the same evidence`;
  const ranks = (await tracker.listTickets(ticket.projectId, { upNext: true }))
    .flatMap((t) => t.upNextRank ?? [])
    .sort(compareRanks);
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    {
      fields: {
        upNextRank: rankBetween(ranks.at(-1) ?? null, null),
        upNextAt: now.toISOString(),
        queuedStep: null,
        queuedAt: null,
        sentBackReason: why,
      },
      stage: { to: "backlog", forced: false, reason: "The live check needs newer evidence" },
    },
    "system",
  );
  const project = await tracker.getProject(ticket.projectId);
  if (project?.autoRefine && !project.paused) return;
  const note = `Needs you: ${why}. Auto-refine is off in this project, so refine it with Claude here.`;
  await flagForAndy(tracker, ticket, "not_ready", note, now);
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
 * A wrong result. Criteria no earlier bug of this ticket lists get one bug, which it waits for;
 * without any, it waits for the open bugs that list the wrong ones, or goes to refine once those
 * are closed.
 */
async function applyWrong(
  tracker: VerdictTracker,
  ticket: Ticket,
  runId: string,
  wrong: readonly JudgedCriterion[],
  now: Date,
): Promise<string> {
  const filed = await filedBugs(tracker, ticket);
  const fresh = wrong.filter((c) => !filed.some((bug) => lists(bug, c)));
  const known = filed.filter((bug) => wrong.some((c) => lists(bug, c)));
  const open = known.filter((t) => !isClosed(t));
  const closed = known.at(-1);
  const linkTo = (t: Ticket) => `[${t.key}](${ticketHref(t.projectId, t.key)})`;
  if (closed && open.length === 0 && fresh.length === 0) {
    await sendToRefine(tracker, ticket, closed, now);
    return `Live check: wrong again, though ${linkTo(closed)} is closed. No second bug was filed: the ticket is in Up next, for refine to list newer evidence.`;
  }
  const bugs = [...open];
  if (fresh.length > 0) {
    const bug = liveCheckBug(ticket, runId, fresh);
    bugs.push(await tracker.createTicket(ticket.projectId, bug, "system"));
  }
  const keys = bugs.map((b) => b.key);
  const stage = {
    to: "ready" as const,
    forced: false,
    reason: `Live check: see ${keys.join(", ")}`,
  };
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    {
      fields: { blockedBy: [...new Set([...ticket.blockedBy, ...keys])] },
      ...(ticket.stage === "in_progress" ? { stage } : {}),
    },
    "system",
  );
  return `Live check: wrong. Filed ${bugs.map(linkTo).join(", ")}; this ticket waits for that, then runs again.`;
}

/**
 * Applies a live check's result (AI-1468). Wrong: one bug ticket, which blocks this one, so the
 * check runs again after the fix. The same criterion wrong again after that: refine, never a second
 * bug for it. Every criterion proved: Done. Anything else: back to Ideas with what is missing. The
 * summary is the ticket's comment and stays on the ticket. Safe to replay: a ticket that already
 * moved on is left alone, and a bug already filed is reused.
 */
export async function applyLiveCheck(
  tracker: VerdictTracker,
  tickets: LiveCheckTickets,
  run: Pick<Run, "id" | "projectId" | "ticketId" | "prompt">,
  output: unknown,
  now: Date,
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
  if (!ticket.liveCheck) {
    // Made a build while the check ran: the finding is a comment, and the ticket can be built.
    if (ticket.stage === "in_progress") {
      const reason = "It was made a build while its live check ran";
      await tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { stage: { to: "ready", forced: false, reason } },
        "system",
      );
    }
    const lead =
      "Live check: the ticket was made a build while it ran, so its result changes nothing.";
    return { summary: report(lead, summary, criteria) };
  }
  if (!sameCriteria(ticket, criteria)) {
    const why = "its acceptance criteria changed while the check ran, so it has to run again";
    await sendBackUnanswered(tracker, ticket, why);
    return { summary: report(`Live check, back to Ideas: ${why}.`, summary, criteria) };
  }
  const wrong = criteria.filter((c) => c.result === "wrong");
  if (wrong.length > 0) {
    const lead = await applyWrong(tracker, ticket, run.id, wrong, now);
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
