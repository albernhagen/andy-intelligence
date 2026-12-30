import {
  WorkTrackerError,
  notFound,
  type AnsweredVia,
  type EventActor,
  type NewQuestion,
  type Question,
  type Ticket,
  type TicketEvent,
} from "@andy/contracts";
import { checkDor, heldGaps, isHeld } from "./dor";
import { DomainError } from "./errors";
import { questionsFlag, questionsReason, systemReasonOf, type FlagWhy } from "./needs-you-reason";
import { can, requireCan } from "./permissions";
import { mergeSiblingQuestions, questionMatchKey, siblingsOf } from "./merged-questions";
import { MAX_OPEN_QUESTIONS_PER_TICKET, assumptionQuestion } from "./refine-gate";
import { dispatchCheckAt, queuedSoon } from "./dispatch-soon";
import { TicketMoves } from "./ticket-moves";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "tickets", ...fields }));
}

/** Questions, assumptions, flags and comments of `TicketService` (split by file, AI-1109). */
export class TicketQuestions extends TicketMoves {
  /**
   * Andy turns one of refine's assumptions into a question (ADR-0075). A Ready ticket goes back
   * to Up next, so it can't be built around the open question; once a build has started, it's too
   * late. Promoted questions don't count against the daily cap: Andy is spending his own time.
   */
  async promoteAssumption(
    projectId: string,
    ticketId: string,
    assumptionId: string,
    actor: EventActor,
  ): Promise<Question> {
    requireCan(actor, "promote_assumption", projectId);
    const ticket = await this.require(projectId, ticketId);
    const assumption = ticket.refineAssumptions.find((a) => a.id === assumptionId);
    if (!assumption) throw notFound("assumption", assumptionId);
    if (assumption.status !== "assumed") {
      throw new DomainError("not_promotable", `that assumption is already ${assumption.status}`);
    }
    if (ticket.stage !== "backlog" && ticket.stage !== "ready") {
      throw new DomainError("not_promotable", `${ticket.key} is already ${ticket.stage}`);
    }
    const open = await this.openQuestionCount(ticketId);
    if (open >= MAX_OPEN_QUESTIONS_PER_TICKET) {
      throw new DomainError("not_promotable", `${ticket.key} has ${open} open questions`, [
        "answer one first",
      ]);
    }
    const question = await this.tracker.askQuestion(
      projectId,
      ticketId,
      assumptionQuestion(assumption),
      actor,
    );
    try {
      await this.tracker.updateTicket(
        projectId,
        ticketId,
        {
          fields: {
            needsAttention: true,
            needsYouReason: questionsReason(this.now()),
            dorStatus: "not_met",
            refineAssumptions: ticket.refineAssumptions.map((a) =>
              a.id === assumptionId ? { ...a, status: "promoted", questionId: question.id } : a,
            ),
            ...(ticket.upNextRank === null
              ? { upNextRank: await this.endOfUpNext(projectId) }
              : {}),
          },
          ...(ticket.stage === "ready"
            ? { stage: { to: "backlog" as const, forced: false, reason: "Assumption promoted" } }
            : {}),
          ifUpdatedAt: ticket.updatedAt,
        },
        "system",
      );
    } catch (err) {
      await this.tracker.withdrawQuestion(question.id, "system");
      throw err;
    }
    return question;
  }

  /**
   * Andy lets a held gap (AI-75, ADR-0087) stand as an assumption, which releases the ticket to
   * the Ready checklist check: with nothing else missing it goes to Ready, as an answer does.
   * Only a held gap needs this; any other assumption already stands.
   */
  async acceptAssumption(
    projectId: string,
    ticketId: string,
    assumptionId: string,
    actor: EventActor,
  ): Promise<Ticket> {
    requireCan(actor, "accept_assumption", projectId);
    const ticket = await this.require(projectId, ticketId);
    const assumption = ticket.refineAssumptions.find((a) => a.id === assumptionId);
    if (!assumption) throw notFound("assumption", assumptionId);
    if (!isHeld(assumption)) {
      throw new DomainError("not_acceptable", "only a held gap waits to be accepted", [
        `that assumption is ${assumption.status}${assumption.demotedBy ? "" : " and not held by a cap"}`,
      ]);
    }
    if (ticket.stage !== "backlog") {
      throw new DomainError("not_acceptable", `${ticket.key} is already ${ticket.stage}`);
    }
    const refineAssumptions = ticket.refineAssumptions.map((a) =>
      a.id === assumptionId ? { ...a, status: "accepted" as const } : a,
    );
    const open = await this.openQuestionCount(ticketId);
    const dor = checkDor({ ...ticket, refineAssumptions }, open);
    const met = dor.met;
    // An answered gap still needs its re-refine: clear the flag so the dispatcher runs it.
    const gapWaiting = refineAssumptions.some((a) => a.status === "answered");
    const fieldsMissing = open === 0 && !met && !gapWaiting;
    const accepted = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          refineAssumptions,
          dorStatus: met ? "met" : "not_met",
          ...(fieldsMissing
            ? {
                needsAttention: true,
                needsYouReason: systemReasonOf("not_ready", acceptedNote(dor.missing), this.now()),
              }
            : questionsFlag(open > 0, this.now())),
        },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
    log("INFO", "held gap accepted", { ticket: ticket.key, assumptionId });
    const next = met && !gapWaiting ? "promote" : fieldsMissing ? "repair" : "dispatch";
    await this.afterAccept(accepted, next, open, actor);
    return this.require(projectId, ticketId);
  }

  /**
   * What follows an accepted held gap: Ready when nothing is missing; else the repair refine for
   * the missing fields (AI-1024), whose start clears the flag; else the dispatcher's next run.
   */
  protected async afterAccept(
    ticket: Ticket,
    next: "promote" | "repair" | "dispatch",
    open: number,
    actor: EventActor,
  ): Promise<void> {
    const upNext = ticket.upNextRank !== null;
    if (next === "promote" && upNext) return void (await this.promote(ticket));
    if (next === "repair" && upNext && this.heldAccepted) {
      // AI-1088: the refine starts through GitHub, so it runs after the accept answered.
      if (await this.queueHeldAccept(ticket)) return;
      // Not started (held questions left, refined once, a cap): the flag stays, naming the gaps.
      if (await this.heldAccepted(ticket.projectId, ticket.id, actor)) return;
      log("INFO", "no repair refine after accept", { ticket: ticket.key });
    }
    if (open === 0) await this.dispatchNext?.(ticket.projectId);
  }

  /**
   * Queues the repair refine `finishHeldAccept` starts; false when it must run inline. The check
   * names only the ticket: the actor is read back from the accept's stored event, never carried in
   * the request (packages/contracts/AGENTS.md).
   */
  protected async queueHeldAccept(ticket: Ticket): Promise<boolean> {
    return queuedSoon(this.followUps, {
      kind: "held_accept",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      at: dispatchCheckAt(this.now()),
    });
  }

  /**
   * AI-1088: the queued part of a held accept: the repair refine as the accepting actor's own Do
   * all; when it doesn't start, the dispatcher's next run once no question is open, as the inline
   * accept does. The actor is the one on the ticket's latest held accept event; with none, nothing
   * starts.
   */
  async finishHeldAccept(
    projectId: string,
    ticketId: string,
  ): Promise<"started" | "dispatched" | "not_started"> {
    const actor = await this.heldAcceptActor(projectId, ticketId);
    if (!actor) {
      log("INFO", "no held accept to finish", { projectId, ticketId });
      return "not_started";
    }
    if (this.heldAccepted && (await this.heldAccepted(projectId, ticketId, actor))) {
      return "started";
    }
    log("INFO", "no repair refine after accept", { projectId, ticketId });
    if ((await this.openQuestionCount(ticketId)) > 0) return "not_started";
    await this.dispatchNext?.(projectId);
    return "dispatched";
  }

  /** Who made the ticket's latest held accept: the newest edit that accepted an assumption. */
  protected async heldAcceptActor(projectId: string, ticketId: string): Promise<EventActor | null> {
    const events = await this.tracker.listEvents(projectId, ticketId);
    const accept = events
      .filter((e) => e.kind === "fields_changed" && acceptsAssumption(e.data))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return accept?.actor ?? null;
  }

  /** The MCP form of `promoteAssumption`. */
  async promoteAssumptionByKey(key: string, assumptionId: string, actor: EventActor) {
    const ticket = await this.findByKey(key);
    return this.promoteAssumption(ticket.projectId, ticket.id, assumptionId, actor);
  }

  /** Takes the ticket out of the Needs-you inbox unless a question is still open. */
  async unflag(projectId: string, ticketId: string, actor: EventActor): Promise<Ticket> {
    const open = await this.openQuestionCount(ticketId);
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields:
          open > 0
            ? { needsAttention: true, needsYouReason: questionsReason(this.now()) }
            : { needsAttention: false },
      },
      actor,
    );
  }

  /**
   * Puts the ticket in the Needs-you inbox. The system and agents say why (ADR-0189): the cause
   * and a note that says what to do, stored beside the flag. The caller writes its own timeline
   * comment. A person may flag without one.
   */
  flag(projectId: string, ticketId: string, actor: EventActor, why?: FlagWhy): Promise<Ticket> {
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          needsAttention: true,
          ...(why
            ? { needsYouReason: systemReasonOf(why.cause, why.note, this.now(), why.run) }
            : {}),
        },
      },
      actor,
    );
  }

  comment(projectId: string, ticketId: string, body: string, actor: EventActor) {
    return this.tracker.addComment(projectId, ticketId, body, actor);
  }

  history(projectId: string, ticketId: string): Promise<TicketEvent[]> {
    return this.tracker.listEvents(projectId, ticketId);
  }

  /** An open question flags the ticket Needs-you and blocks Ready. Cancelled tickets take none. */
  async ask(
    projectId: string,
    ticketId: string,
    input: NewQuestion,
    actor: EventActor,
  ): Promise<Question> {
    const ticket = await this.require(projectId, ticketId);
    if (ticket.stage === "cancelled") {
      throw new DomainError("invalid_transition", `${ticket.key} is cancelled; reopen it first`);
    }
    const question = await this.tracker.askQuestion(projectId, ticketId, input, actor);
    await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          needsAttention: true,
          needsYouReason: questionsReason(this.now()),
          dorStatus: "not_met",
        },
      },
      "system",
    );
    return question;
  }

  /**
   * Answering re-checks the Ready checklist and clears Needs-you when nothing is open. The
   * last answer on a Backlog ticket that now meets the DoR moves it to Ready (ARCHITECTURE §4.1:
   * exit is automatic), as "system", through the same checks as any move. When the DoR is still
   * unmet, the refine dispatcher may run refine again with the answers.
   */
  async answer(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
    opts: { siblings?: readonly string[] } = {},
  ): Promise<Question> {
    const asked = await this.tracker.getQuestion(questionId);
    requireCan(actor, "answer_question", asked?.projectId ?? null);
    // AI-1055: read before this answer lands, while the merged question is still open. Only the
    // siblings the caller was shown are answered, and only those the server's own rule merges:
    // one asked after the inbox was read stays open, and a request can't name other questions.
    const shown = new Set(opts.siblings ?? []);
    const siblings =
      shown.size > 0 && asked
        ? (await this.siblingQuestions(asked)).filter((q) => shown.has(q.id))
        : [];
    const question = await this.answerOne(questionId, answer, via, actor);
    for (const sibling of siblings) await this.answerSibling(sibling, answer, via, actor);
    return question;
  }

  /**
   * The open questions merged with `asked` (AI-1055, `mergeSiblingQuestions`): the same question
   * on sibling tickets of its epic, by the rule the inbox merges them with.
   */
  protected async siblingQuestions(asked: Question): Promise<Question[]> {
    const open = await this.tracker.listQuestions({ projectId: asked.projectId, status: "open" });
    const key = questionMatchKey(asked);
    const matching = [
      asked,
      ...open.filter((q) => q.id !== asked.id && questionMatchKey(q) === key),
    ];
    if (matching.length < 2) return [];
    const tickets = new Map(
      (await this.projectTickets.list(asked.projectId)).map((t) => [t.id, t] as const),
    );
    // The answer's own question counts as open for the grouping, as the inbox showed it.
    const asShown = matching.map((q) =>
      q.id === asked.id ? { ...q, status: "open" as const } : q,
    );
    return siblingsOf(asked.id, mergeSiblingQuestions(asShown, tickets), asShown);
  }

  /**
   * Records a merged answer on one sibling question. The caller's access is checked on the
   * sibling's own project before the write; one answered or withdrawn meanwhile, or that fails,
   * is skipped and logged, so the rest are still answered.
   */
  protected async answerSibling(
    sibling: Question,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<void> {
    if (!can(actor, "answer_question", sibling.projectId)) {
      log("WARNING", "merged answer skipped: no access", { questionId: sibling.id });
      return;
    }
    try {
      await this.answerOne(sibling.id, answer, via, actor);
    } catch (err) {
      log("WARNING", "merged answer skipped", { questionId: sibling.id, error: String(err) });
    }
  }

  protected async answerOne(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<Question> {
    const question = await this.tracker.answerQuestion(questionId, answer, via, actor);
    if (isLeftoverDecision(question)) await this.settleDecision(question, actor);
    else await this.afterAnswer(question);
    await this.answered?.(question, actor);
    return question;
  }

  /** Re-checks the answered question's ticket: its flag, the Ready checklist and the next move. */
  protected async afterAnswer(question: Question): Promise<void> {
    const ticket = await this.require(question.projectId, question.ticketId);
    const open = await this.openQuestionCount(ticket.id);
    const dor = checkDor(ticket, open);
    const met = dor.met;
    // A promoted assumption's answer needs its own small re-refine before Ready (ADR-0075).
    const promotedGap = ticket.refineAssumptions.some((a) => a.questionId === question.id);
    // Only Up next goes to Ready on an answer: an Idea hasn't passed the gate. Any answered gap,
    // not just this one, still needs its re-refine first.
    const gapWaiting = promotedGap || ticket.refineAssumptions.some((a) => a.status === "answered");
    // A held gap waiting on a cap keeps the ticket in Needs-you (AI-75), unless a re-refine is
    // due: an answered gap, or the Ready checklist misses more than the held gaps.
    const held =
      heldGaps(ticket).length > 0 &&
      !gapWaiting &&
      checkDor({ ...ticket, refineAssumptions: [] }, open).met;
    await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      {
        fields: {
          // AI-1199: with no question open, held questions are the ask, as refine flags them
          // (`not_ready`), so the box lists them with Accept; `questions` would offer nothing.
          ...(open === 0 && held
            ? {
                needsAttention: true,
                needsYouReason: systemReasonOf(
                  "not_ready",
                  `The questions are answered, but the Ready checklist still misses: ${dor.missing.join(", ")}.`,
                  this.now(),
                ),
              }
            : questionsFlag(open > 0, this.now())),
          dorStatus: met ? "met" : "not_met",
          ...(promotedGap
            ? {
                refineAssumptions: ticket.refineAssumptions.map((a) =>
                  a.questionId === question.id
                    ? { ...a, status: "answered", answeredAt: question.answeredAt }
                    : a,
                ),
              }
            : {}),
        },
      },
      "system",
    );
    if (met && !gapWaiting && ticket.upNextRank !== null && ticket.stage === "backlog") {
      await this.promote(ticket);
    } else if (ticket.stage === "backlog") {
      // Refine waits for the last answer by itself; a freed slot may ask a held gap (AI-75).
      await this.dispatchNext?.(ticket.projectId);
    }
  }

  /**
   * AI-1221: Andy's answer to a build's leftover decision does what its option says. `build` puts
   * the ticket in Up next (refine runs first, since it has no Ready fields); `close` moves it to
   * Done with the answer as the move's reason. An answer that is none of the options can't be
   * acted on, so the ticket stays flagged as a step for Andy saying what he answered. Only a ticket
   * still in Backlog is moved: one Andy moved meanwhile keeps his move, and the answer stands.
   */
  protected async settleDecision(question: Question, actor: EventActor): Promise<void> {
    const ticket = await this.require(question.projectId, question.ticketId);
    const open = await this.openQuestionCount(ticket.id);
    const answer = question.answer ?? "";
    const effect = question.choices.find((c) => c.label === answer)?.effect ?? null;
    if (ticket.stage !== "backlog" || open > 0) {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: questionsFlag(open > 0, this.now()) },
        "system",
      );
      return;
    }
    if (effect === null) {
      await this.flagUnsettled(
        ticket,
        `You answered "${answer}", which is none of the options, so nothing moved: move this ticket to Up next to build it, or to Done.`,
      );
      return;
    }
    try {
      await this.actOnDecision(ticket, effect, answer, actor);
    } catch (err) {
      // The answer is stored already: a write that lost a race (an edit landed meanwhile) or a
      // refused move must not fail it, so the ticket stays Andy's step, saying what to do.
      const conflict = err instanceof WorkTrackerError && err.code === "conflict";
      if (!conflict && !(err instanceof DomainError)) throw err;
      log("WARNING", "leftover decision not acted on", { ticket: ticket.key, error: err.message });
      const where = effect === "build" ? "Up next" : "Done";
      await this.flagUnsettled(
        ticket,
        `You answered "${answer}", but the ticket changed meanwhile, so it didn't move: move it to ${where}.`,
      );
    }
  }

  /** `build`: into Up next (refine runs first). `close`: a forced move to Done naming the answer. */
  private async actOnDecision(
    ticket: Ticket,
    effect: "build" | "close",
    answer: string,
    actor: EventActor,
  ): Promise<void> {
    if (effect === "build") {
      if (ticket.upNextRank === null) {
        await this.enterUpNext(ticket, await this.endOfUpNext(ticket.projectId), actor);
        await this.dispatchNext?.(ticket.projectId);
      }
      log("INFO", "leftover decision sent to up next", { ticket: ticket.key });
      return;
    }
    const cleared = await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      { fields: { needsAttention: false }, ifUpdatedAt: ticket.updatedAt },
      "system",
    );
    // Done isn't Backlog's next stage, so the move is forced; the reason records the answer.
    await this.writeMove(cleared, "done", actor, true, `Decided: ${answer}`.slice(0, 500));
    log("INFO", "leftover decision closed", { ticket: ticket.key });
  }

  /** Keeps a leftover decision as Andy's step (`todo`, Move to Done), with what he must do. */
  private async flagUnsettled(ticket: Ticket, note: string): Promise<void> {
    await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      {
        fields: { needsAttention: true, needsYouReason: systemReasonOf("todo", note, this.now()) },
      },
      "system",
    );
  }

  /**
   * Backlog → Ready by "system". `move` re-reads the ticket, re-checks the DoR and writes with
   * `ifUpdatedAt`, so an edit that lands meanwhile wins; the answer stands either way and Andy
   * can still move the ticket himself.
   */
  protected async promote(ticket: Ticket): Promise<void> {
    try {
      await this.move(ticket.projectId, ticket.id, "ready", "system");
      log("INFO", "ticket moved to ready after its last answer", { ticket: ticket.key });
    } catch (err) {
      const conflict = err instanceof WorkTrackerError && err.code === "conflict";
      if (!conflict && !(err instanceof DomainError)) throw err;
      log("WARNING", "ticket not moved to ready after its last answer", {
        ticket: ticket.key,
        reason: err.message,
      });
    }
  }
}

/** A build's leftover decision (AI-1221): a question whose options say what they do. */
export function isLeftoverDecision(question: Pick<Question, "choices">): boolean {
  return question.choices.some((c) => c.effect !== undefined);
}

/** Whether a `fields_changed` event's data turned an assumption to accepted (AI-1088). */
function acceptsAssumption(data: Record<string, unknown>): boolean {
  const change = (data.diff as Record<string, { from?: unknown; to?: unknown }> | undefined)
    ?.refineAssumptions;
  if (!change) return false;
  const accepted = (list: unknown) =>
    Array.isArray(list)
      ? list.filter((a) => (a as { status?: unknown } | null)?.status === "accepted").length
      : 0;
  return accepted(change.to) > accepted(change.from);
}

/**
 * The note an accepted held question leaves while the Ready checklist still misses something
 * (AI-1379): another held question is named as still waiting, not as if this one weren't taken.
 */
export function acceptedNote(missing: readonly string[]): string {
  const held = missing.find((m) => HELD_MISSING.test(m));
  const n = held ? Number(HELD_MISSING.exec(held)?.[1]) : 0;
  const rest = missing.filter((m) => m !== held);
  const parts = [
    ...(n > 0
      ? [`${n} more held question${n === 1 ? " waits" : "s wait"} to be accepted or asked`]
      : []),
    ...(rest.length > 0 ? [`the Ready checklist still misses: ${rest.join(", ")}`] : []),
  ];
  return `That held question is accepted; ${parts.join(", and ")}.`;
}

/** The Ready checklist's held-question gap, as `checkDor` words it. */
const HELD_MISSING = /^(\d+) held questions? asked or accepted$/;
