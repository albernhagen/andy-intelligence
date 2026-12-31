import {
  AutopilotAction,
  NeedsYouReason,
  compareRanks,
  configChangeId,
  type Assumption,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type GapCost,
  type PullRequestState,
  type Question,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionComment,
  actedSince,
  undoneSubjects,
  withAction,
  type AutopilotContext,
} from "./autopilot";
import { isHaltingTicket } from "./critical-blockers";
import { heldGaps } from "./dor";
import { DomainError } from "./errors";
import { sampleUniform } from "./merged-pr-audit";
import { AUTOPILOT_ACTOR } from "./permissions";
import { rankBetween } from "./ranks";
import type { RunService } from "./runs";
import type { TicketService } from "./tickets";
import { answerHold, namedPrs, type PrStates } from "./tolerance";

/**
 * Autopilot takes recommended answers (AI-1015, ADR-0428; widened by AI-1364). On any ticket,
 * whatever its size, risk or confidence and scored or not, it answers each open question and
 * accepts each held question that has a recommendation, unless the question is about spend or
 * trust (refine's cost `spend` or `trust`, or the keyword guard: security, spend, merge rules,
 * goals), needs facts only Andy has, or has no cost rating; those wait for Andy and say which
 * of those is why. One action per ticket, logged with
 * Undo, which opens every answer it took again. Its own daily cap (`answersPerDay`), apart from
 * the shared one, so a pile of held questions never waits on it.
 */

/** Flagged tickets one pass reads at most (ADR-0191). */
export const ANSWERS_SCAN_MAX = 50;

/** PR states one pass reads at most (ADR-0191, AI-1431); a PR past it stays unread. */
export const PR_LOOKUPS_PER_PASS = 10;

/** Reads a PR's state in a repo (AI-1431); null when it can't be read. */
export type PrStateReader = (repo: string, number: number) => Promise<PullRequestState | null>;

/** One answer Autopilot could take: an open question, or a held question (an assumption). */
export interface AnswerItem {
  kind: "question" | "held";
  id: string;
  question: string;
  cost: GapCost | null;
  /** The recommended answer; null: none to take. */
  answer: string | null;
  /**
   * AI-1410: true when the recommended answer is a build hand-off option that only closes the
   * ticket (ADR-0570 `effect: close`). Closing starts no paid run, so an unrated one may be taken.
   */
  closesOnly?: boolean;
}

/** A ticket as far as the rule reads it (the inbox's "Why you" passes the same shape). */
export type AnswersTicket = Pick<
  Ticket,
  "id" | "stage" | "archived" | "needsAttention" | "needsYouReason"
> &
  Partial<Pick<Ticket, "type" | "title" | "size" | "risk" | "confidence" | "refineAssumptions">>;

/** An open question as far as the rule reads it. */
export type AnswersQuestion = Pick<Question, "id" | "text" | "suggestedAnswer"> &
  Partial<Pick<Question, "cost" | "recommendation" | "choices">>;

/**
 * The answers Autopilot could take on the ticket: its open questions, then its held questions.
 * A question asked from a held one (promoted, or asked once the cap allowed) has the cost refine
 * gave the held one when the question itself has none.
 */
export function answerItems(
  ticket: Pick<AnswersTicket, "refineAssumptions">,
  open: readonly AnswersQuestion[],
): AnswerItem[] {
  const assumptions = ticket.refineAssumptions ?? [];
  const asked = open.map<AnswerItem>((q) => {
    const answer = q.recommendation?.answer ?? q.suggestedAnswer ?? null;
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const chosen = answer ? q.choices?.find((c) => same(c.label, answer)) : undefined;
    return {
      kind: "question",
      id: q.id,
      question: q.text,
      cost: q.cost ?? assumptions.find((a) => a.questionId === q.id)?.cost ?? null,
      answer,
      ...(chosen?.effect === "close" ? { closesOnly: true } : {}),
    };
  });
  const held = heldGaps(ticket).map<AnswerItem>((a) => ({
    kind: "held",
    id: a.id,
    question: a.question,
    cost: a.cost,
    answer: heldAnswer(a),
  }));
  return [...asked, ...held];
}

/**
 * The PRs worth reading for an item (AI-1431): those it names, when reading every one as open
 * would let Autopilot take its answer. An item held whatever their state spends no read.
 */
function worthReading(item: AnswerItem): number[] {
  const named = namedPrs(`${item.question}\n${item.answer ?? ""}`);
  if (named.length === 0) return [];
  const allOpen = new Map(named.map((n) => [n, "open" as const]));
  return itemHold(item, allOpen) === null ? named : [];
}

/**
 * The PRs one pass reads (AI-1454), at most `PR_LOOKUPS_PER_PASS`: never-read ones first, then the
 * longest unread, so tickets held on a closed or unreadable PR don't take the same reads every pass.
 * Each group is one answer's PRs, newest flag first; it is read whole or not at all. The service
 * scales to zero and forgets `lastRead`, so only half the reads are sure to go to the newest
 * never-read groups; the other never-read ones are drawn at random, so an older one gets a turn.
 */
function chooseReads(
  groups: number[][],
  lastRead: ReadonlyMap<number, number>,
  random: () => number,
): Set<number> {
  const age = (group: number[]) => Math.min(...group.map((n) => lastRead.get(n) ?? 0));
  const unread = groups.filter((g) => age(g) === 0);
  let newest = 0;
  let kept = 0;
  for (const group of unread) {
    kept += group.length;
    if (newest > 0 && kept > PR_LOOKUPS_PER_PASS / 2) break;
    newest++;
  }
  const rest = unread.slice(newest);
  const order = [
    ...unread.slice(0, newest),
    ...sampleUniform(rest, rest.length, random),
    ...groups.filter((g) => age(g) > 0).sort((a, b) => age(a) - age(b)),
  ];
  const chosen = new Set<number>();
  for (const group of order) {
    const more = group.filter((n) => !chosen.has(n));
    if (chosen.size + more.length > PR_LOOKUPS_PER_PASS) continue;
    for (const n of more) chosen.add(n);
  }
  return chosen;
}

/** Accepting a held question lets refine's assumption stand: its recommendation, or its text. */
const heldAnswer = (a: Pick<Assumption, "text" | "recommendation">): string =>
  a.recommendation?.answer ?? a.text;

/** Why one item waits for Andy; null: Autopilot may take its recommended answer. */
export function itemHold(item: AnswerItem, prs?: PrStates): AutopilotAskReason | null {
  if (!item.answer) return "no_recommendation";
  // AI-1410: an unrated hand-off decision whose recommendation only closes its ticket is judged
  // as reversible (the keyword guards still read it); one that builds still waits (ADR-0570).
  const cost = item.cost ?? (item.closesOnly ? "reversible" : null);
  return answerHold(cost, `${item.question}\n${item.answer}`, item.answer, prs);
}

export interface AnswersContext extends AutopilotContext {
  /** Tickets Autopilot answered in the last 24 hours (`answersPerDay`). */
  answersLastDay: number;
}

export type AnswersChoice =
  { act: true; items: AnswerItem[]; reason: string } | { act: false; why: AutopilotAskReason };

/**
 * Whether the ticket is one the rule reads: flagged, in Backlog, not halting, not an epic (an
 * epic's questions belong to its breakdown, which `AutopilotDrafts` decides).
 */
function inScope(ticket: AnswersTicket): boolean {
  return (
    ticket.needsAttention &&
    !ticket.archived &&
    ticket.type !== "epic" &&
    ticket.stage === "backlog" &&
    !isHaltingTicket(ticket)
  );
}

/**
 * The act-or-ask rule (null: the ticket has nothing to answer, or isn't one the rule reads). Ask
 * when Autopilot is off, Andy undid an earlier answer on it, every answer waits (named by the
 * first one's reason), or the daily cap is used. The ticket's size, risk and confidence, scored or
 * not, never hold it (AI-1364). Otherwise act on every answer that may be taken; the rest stay
 * Andy's.
 */
export function answersChoice(
  ticket: AnswersTicket,
  items: readonly AnswerItem[],
  ctx: AnswersContext,
  prs?: PrStates,
): AnswersChoice | null {
  if (items.length === 0 || !inScope(ticket)) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  const takeable = items.filter((i) => itemHold(i, prs) === null);
  if (takeable.length === 0)
    return { act: false, why: (items[0] && itemHold(items[0], prs)) ?? "no_rule" };
  if (ctx.answersLastDay >= AUTOPILOT_LIMITS.answersPerDay) {
    return { act: false, why: "daily_cap" };
  }
  const reason =
    `Took the recommended answer on ${takeable.length} question(s), none about spend, access, merge rules or goals: ` +
    takeable.map((i) => `"${i.answer}"`).join("; ");
  return { act: true, items: takeable, reason: reason.slice(0, 500) };
}

const DAY_MS = 86_400_000;

/** The rule's context for a project, from its stored log. */
export function answersContext(
  state: Pick<AutopilotLogState, "actions"> | null,
  now: Date,
): AnswersContext {
  const since = now.getTime() - DAY_MS;
  return {
    enabled: true,
    undone: undoneSubjects(state),
    lastDay: 0,
    answersLastDay: (state?.actions ?? []).filter(
      (a) => a.kind === "accept_recommendation" && !a.askedBy && Date.parse(a.at) > since,
    ).length,
  };
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-answers", ...fields }));
}

/** When the ticket's flag went up, or its creation when it has none stored. */
const flaggedAt = (t: Pick<Ticket, "needsYouReason" | "createdAt">): string =>
  t.needsYouReason?.at ?? t.createdAt;

/** Assumptions it accepted are held again; those behind a question it answered are promoted again. */
function heldAgain(
  assumptions: Ticket["refineAssumptions"],
  answers: { questionIds: readonly string[]; assumptionIds: readonly string[] },
): Ticket["refineAssumptions"] {
  const reopened = new Set(answers.questionIds);
  const accepted = new Set(answers.assumptionIds);
  return assumptions.map((a) => {
    if (accepted.has(a.id) && a.status === "accepted") return { ...a, status: "assumed" as const };
    if (a.questionId && reopened.has(a.questionId) && a.status !== "promoted") {
      return { ...a, status: "promoted" as const, answeredAt: null, settledBy: null };
    }
    return a;
  });
}

export class AutopilotAnswers {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      | "getProject"
      | "getTicket"
      | "listTickets"
      | "listQuestions"
      | "updateTicket"
      | "addComment"
      | "reopenQuestion"
      | "getQuestion"
    >,
    private readonly store: AutopilotLog,
    private readonly tickets: Pick<TicketService, "answer" | "acceptAssumption" | "move">,
    private readonly runs: Pick<RunService, "activeForTicket" | "cancelForTicket">,
    options: {
      now?: () => Date;
      /** AI-1431: reads the PRs a question names; absent, the rule reads the text alone. */
      prState?: PrStateReader;
      /** Draws which older never-read PRs a pass reads (AI-1454); returns [0, 1). */
      random?: () => number;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.prState = options.prState;
    this.random = options.random ?? Math.random;
  }

  private readonly now: () => Date;
  private readonly prState: PrStateReader | undefined;
  private readonly random: () => number;

  /**
   * Per project, the pass that last read each PR (AI-1454). In memory only: after a restart
   * every PR counts as never read (see `chooseReads`).
   */
  private readonly lastRead = new Map<string, Map<number, number>>();
  private passes = 0;

  /**
   * Takes the recommended answers on the project's flagged tickets, oldest
   * flag first, at most `answersPerPass` tickets. Never throws.
   */
  async pass(projectId: string): Promise<AutopilotAction[]> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused) return [];
      const flagged = (await this.tracker.listTickets(projectId, { needsAttention: true }))
        .filter((t) => inScope(t))
        .sort((a, b) => flaggedAt(a).localeCompare(flaggedAt(b)))
        .slice(0, ANSWERS_SCAN_MAX);
      if (flagged.length === 0) return [];
      const open = await this.tracker.listQuestions({ projectId, status: "open" });
      // Reads go only where they can change the outcome (PR 1308 review), so held or settled
      // tickets never use up the cap a newer question needs.
      const log = this.prState ? await this.store.get(projectId) : null;
      const undone = undoneSubjects(log);
      const rows = flagged.map((ticket) => {
        const items = answerItems(
          ticket,
          open.filter((q) => q.ticketId === ticket.id),
        );
        const settled =
          undone.has(ticket.id) ||
          (log !== null && actedSince(log, ticket.id, Date.parse(flaggedAt(ticket))));
        const reads = settled ? [] : items.map(worthReading).filter((r) => r.length > 0);
        return { ticket, items, reads };
      });
      // With several repos a "PR #N" could be any of them, so none is read and it holds.
      const prs = this.prLookups(
        projectId,
        project.repos.length === 1 ? project.repos[0] : undefined,
        rows.flatMap((r) => r.reads).reverse(),
      );
      const taken: AutopilotAction[] = [];
      for (const { ticket, items, reads } of rows) {
        if (taken.length >= AUTOPILOT_LIMITS.answersPerPass) break;
        if (items.length === 0) continue;
        const states = await prs(reads.flat());
        const action = await this.actOn(projectId, ticket, items, states);
        if (action) taken.push(action);
      }
      return taken;
    } catch (err) {
      log("ERROR", "autopilot answers pass failed", { projectId, error: String(err) });
      return [];
    }
  }

  /**
   * The pass's PR reader (AI-1431): each PR `chooseReads` picks is read once; a failed or unpicked
   * read is null, which never lifts a hold. Undefined with no reader or repo.
   */
  private prLookups(
    projectId: string,
    repo: string | undefined,
    groups: number[][],
  ): (numbers: number[]) => Promise<PrStates | undefined> {
    const reader = this.prState;
    if (!reader || !repo) return () => Promise.resolve(undefined);
    // Only PRs still worth reading are remembered, so the memory stays small.
    const wanted = new Set(groups.flat());
    const lastRead = this.lastRead.get(projectId) ?? new Map<number, number>();
    this.lastRead.set(projectId, lastRead);
    for (const n of lastRead.keys()) if (!wanted.has(n)) lastRead.delete(n);
    const chosen = chooseReads(groups, lastRead, this.random);
    const pass = ++this.passes;
    const seen = new Map<number, PullRequestState | null>();
    return async (numbers) => {
      if (numbers.length === 0) return undefined;
      for (const n of numbers) {
        if (seen.has(n)) continue;
        if (!chosen.has(n)) {
          seen.set(n, null);
          continue;
        }
        lastRead.set(n, pass);
        seen.set(n, await reader(repo, n).catch(() => null));
      }
      return seen;
    };
  }

  private async actOn(
    projectId: string,
    ticket: Ticket,
    items: AnswerItem[],
    prs?: PrStates,
  ): Promise<AutopilotAction | null> {
    const at = this.now();
    const id = configChangeId();
    const since = Date.parse(flaggedAt(ticket));
    // Choose and take the slot in one atomic step, from the log as stored now.
    const picked = await this.store.update<{
      action: AutopilotAction;
      items: AnswerItem[];
    } | null>(projectId, (state) => {
      const current = state ?? { actions: [] };
      // Once per flag: a concurrent pass that already acted on it leaves it alone.
      if (actedSince(current, ticket.id, since)) return { state: current, result: null };
      const choice = answersChoice(ticket, items, answersContext(current, at), prs);
      if (!choice?.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: "accept_recommendation",
        subject: {
          type: "ticket",
          id: ticket.id,
          title: `${ticket.key}: ${ticket.title}`.slice(0, 200),
        },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        restore: {
          stage: "backlog",
          needsYouReason: ticket.needsYouReason,
          sentBackReason: ticket.sentBackReason,
          answers: {
            questionIds: choice.items.filter((i) => i.kind === "question").map((i) => i.id),
            assumptionIds: choice.items.filter((i) => i.kind === "held").map((i) => i.id),
          },
        },
      });
      return {
        state: { actions: withAction(current.actions, action) },
        result: { action, items: choice.items },
      };
    });
    if (!picked) return null;
    const reserved = picked.action;
    const settled = await this.perform(projectId, ticket, picked.items);
    if (settled.questionIds.length + settled.assumptionIds.length === 0) {
      // Nothing taken (answered or accepted meanwhile): give the slot back.
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
        result: null,
      }));
      return null;
    }
    const done: AutopilotAction = {
      ...reserved,
      restore: {
        needsYouReason: reserved.restore?.needsYouReason ?? null,
        sentBackReason: reserved.restore?.sentBackReason ?? null,
        ...reserved.restore,
        answers: settled,
      },
    };
    const failed = (what: string) => (err: unknown) =>
      log("ERROR", `autopilot follow-up failed: ${what}`, {
        projectId,
        actionId: done.id,
        error: String(err),
      });
    await this.store
      .update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).map((a) => (a.id === done.id ? done : a)) },
        result: null,
      }))
      .catch(failed("answers logged"));
    await this.tracker
      .addComment(projectId, ticket.id, actionComment(done), AUTOPILOT_ACTOR)
      .catch(failed("comment"));
    log("INFO", "autopilot took recommended answers", {
      projectId,
      ticket: ticket.key,
      questions: settled.questionIds.length,
      held: settled.assumptionIds.length,
    });
    return done;
  }

  /**
   * Takes each answer as Autopilot, held questions first (an answer may move the ticket to
   * Ready, after which a held question can't be accepted). Returns what it settled; one that
   * fails is left for Andy and logged.
   */
  private async perform(
    projectId: string,
    ticket: Ticket,
    items: readonly AnswerItem[],
  ): Promise<{ questionIds: string[]; assumptionIds: string[] }> {
    const settled = { questionIds: [] as string[], assumptionIds: [] as string[] };
    for (const { id: assumptionId } of items.filter((i) => i.kind === "held")) {
      try {
        await this.tickets.acceptAssumption(projectId, ticket.id, assumptionId, AUTOPILOT_ACTOR);
        settled.assumptionIds.push(assumptionId);
      } catch (err) {
        // A later step may fail after the accept committed: log it anyway, so Undo can reach it.
        const now = await this.tracker.getTicket(projectId, ticket.id).catch(() => null);
        const a = now?.refineAssumptions.find((x) => x.id === assumptionId);
        if (a?.status === "accepted") settled.assumptionIds.push(assumptionId);
        log("ERROR", "autopilot couldn't accept a held question", {
          projectId,
          ticket: ticket.key,
          assumptionId,
          error: String(err),
        });
      }
    }
    for (const { id: questionId, answer } of items.filter((i) => i.kind === "question")) {
      if (!answer) continue;
      try {
        await this.tickets.answer(questionId, answer, "autopilot", AUTOPILOT_ACTOR);
        settled.questionIds.push(questionId);
      } catch (err) {
        // A later step may fail after the answer committed: log it anyway, so Undo can reach it.
        const q = await this.tracker.getQuestion(questionId).catch(() => null);
        if (q?.status === "answered" && q.answeredVia === "autopilot") {
          settled.questionIds.push(questionId);
        }
        log("ERROR", "autopilot couldn't answer a question", {
          projectId,
          ticket: ticket.key,
          questionId,
          error: String(err),
        });
      }
    }
    return settled;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): every question it answered is
   * open again and every held question it accepted is held again, a refine it freed is cancelled,
   * and the ticket goes back to Up next with its flag as it was. Refused once a build started.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const ticket = await this.tracker.getTicket(projectId, action.subject.id);
    if (!ticket) {
      throw new DomainError("invalid_reference", `ticket ${action.subject.id} not found`);
    }
    if (ticket.stage !== "backlog" && ticket.stage !== "ready") {
      throw new DomainError(
        "not_acceptable",
        `${ticket.key} moved on since Autopilot answered it: its build has started`,
      );
    }
    await this.stopRefine(projectId, ticket);
    const answers = action.restore?.answers ?? { questionIds: [], assumptionIds: [] };
    await this.reopenAll(projectId, answers.questionIds, actor);
    if (ticket.stage === "ready") {
      await this.tickets.move(projectId, ticket.id, "backlog", actor, {
        force: true,
        reason: "Undo of an Autopilot action",
      });
    }
    const now = await this.tracker.getTicket(projectId, ticket.id);
    if (!now) return;
    const refineAssumptions = heldAgain(now.refineAssumptions, answers);
    const reason = NeedsYouReason.safeParse(action.restore?.needsYouReason);
    const upNext = now.upNextRank === null ? await this.endOfUpNext(projectId) : {};
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          ...upNext,
          refineAssumptions,
          needsAttention: true,
          needsYouReason: reason.success ? reason.data : null,
          sentBackReason: action.restore?.sentBackReason ?? null,
          dorStatus: "not_met",
        },
      },
      actor,
    );
  }

  /** Refused once its build started; any other task on the ticket (its refine) is cancelled. */
  private async stopRefine(projectId: string, ticket: Ticket): Promise<void> {
    const active = await this.runs.activeForTicket(projectId, ticket.id);
    if (active.some((r) => r.step === "build")) {
      throw new DomainError("not_acceptable", `${ticket.key}'s build has started`);
    }
    if (active.length > 0) await this.runs.cancelForTicket(projectId, ticket.id);
  }

  private async reopenAll(projectId: string, questionIds: readonly string[], actor: EventActor) {
    for (const questionId of questionIds) {
      await this.tracker.reopenQuestion(questionId, actor).catch((err: unknown) =>
        // Already open (or gone): nothing to open again.
        log("INFO", "question not reopened", { projectId, questionId, error: String(err) }),
      );
    }
  }

  /** An Up next rank after the last one (a ticket moved back to Backlog lands in Ideas). */
  private async endOfUpNext(projectId: string): Promise<{ upNextRank: string; upNextAt: string }> {
    const ranks = (await this.tracker.listTickets(projectId, { upNext: true }))
      .flatMap((t) => t.upNextRank ?? [])
      .sort(compareRanks);
    return {
      upNextRank: rankBetween(ranks.at(-1) ?? null, null),
      upNextAt: this.now().toISOString(),
    };
  }
}
