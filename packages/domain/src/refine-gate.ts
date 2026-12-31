import {
  POST_DEPLOY_CRITERIA_MAX,
  REFINE_LIMITS,
  canTickPostDeploy,
  RefineOutput,
  WorkTrackerError,
  runQuestionId,
  type Assumption,
  type EventActor,
  type NewQuestion,
  type Question,
  type RefineGap,
  type Run,
  type Ticket,
  type TicketFields,
  type WorkTracker,
} from "@andy/contracts";
import { passFindings, webFindingFills } from "./web-search";
import { capWords, checkDor, countOf, heldGaps, isEars } from "./dor";
import { scoreFills } from "./scores";
import { deniedPathsNote, deniedTouches } from "./protected-route";
import { closeSplitParent } from "./split-parent";
import { splitToUpNext, takeParentsPlace } from "./split-up-next";
import { linkSiblingBlockers } from "./sibling-links";
import { questionsReason, questionsFlag, systemReasonOf } from "./needs-you-reason";

function log(severity: "INFO" | "WARNING", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "refine-gate", ...fields }));
}

/** Open questions a ticket may have at once (ADR-0075). */
export const MAX_OPEN_QUESTIONS_PER_TICKET = 3;

/** The window a project's `dailyQuestionCap` counts over. */
export const QUESTION_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The measured rule (ADR-0075): sure and cheap to reverse is an assumption; the rest is asked. */
export function shouldAsk(gap: Pick<RefineGap, "cost" | "confidence">): boolean {
  return gap.cost !== "reversible" || gap.confidence === "unsure";
}

export interface CapRoom {
  /** Open questions on the ticket already. */
  openOnTicket: number;
  /** Refine questions the project opened inside the window. */
  openedToday: number;
  dailyCap: number;
}

export type DemotedBy = "ticket_cap" | "daily_cap";

export interface GapPlan {
  questions: RefineGap[];
  assumptions: { gap: RefineGap; demotedBy: DemotedBy | null }[];
}

/**
 * Sorts each gap into a question or an assumption. Costly gaps take the question slots first; the
 * model's ordering only breaks ties. Gaps past either cap become assumptions marked with the cap
 * that stopped them.
 */
export function planGaps(gaps: readonly RefineGap[], room: CapRoom): GapPlan {
  const plan: GapPlan = { questions: [], assumptions: [] };
  const asked = gaps.filter(shouldAsk);
  const costly = asked.filter((g) => g.cost !== "reversible");
  const unsure = asked.filter((g) => g.cost === "reversible");
  for (const gap of gaps) {
    if (!shouldAsk(gap)) plan.assumptions.push({ gap, demotedBy: null });
  }
  for (const gap of [...costly, ...unsure]) {
    const ticketFull = room.openOnTicket + plan.questions.length >= MAX_OPEN_QUESTIONS_PER_TICKET;
    const dayFull = room.openedToday + plan.questions.length >= room.dailyCap;
    if (ticketFull) plan.assumptions.push({ gap, demotedBy: "ticket_cap" });
    else if (dayFull) plan.assumptions.push({ gap, demotedBy: "daily_cap" });
    else plan.questions.push(gap);
  }
  return plan;
}

/**
 * The fields refine fills: only those the ticket has empty, so a value Andy set is never
 * overwritten; to change one, refine asks (ADR-0058). Each reason goes with the score it explains.
 */
export function refineFills(ticket: Ticket, output: RefineOutput): TicketFields {
  return {
    ...(ticket.type === null ? { type: output.type } : {}),
    ...(ticket.size === null ? { size: output.size, sizeReason: output.sizeReason } : {}),
    // AI-1045: a size with no reason is a gap refine fills itself when it judges the same size;
    // the size stays as set.
    ...(ticket.size !== null &&
    !ticket.sizeReason?.trim() &&
    output.size === ticket.size &&
    output.sizeReason.trim()
      ? { sizeReason: output.sizeReason }
      : {}),
    ...scoreFills(ticket, output),
    ...(ticket.outOfScope.length === 0 ? { outOfScope: output.outOfScope } : {}),
    ...(ticket.touches.length === 0 ? { touches: output.touches } : {}),
    ...(ticket.body.trim() === "" && output.body ? { body: output.body } : {}),
    ...(ticket.acceptanceCriteria.length === 0
      ? { acceptanceCriteria: output.acceptanceCriteria }
      : {}),
    // An epic's outcome (ADR-0108): only an epic, as typed or as refine types it, and never over one.
    ...(ticket.outcome === null && (ticket.type ?? output.type) === "epic" && output.epicOutcome
      ? { outcome: output.epicOutcome }
      : {}),
    // AI-1468: what a live check reads goes stale between tries, so refine's list replaces an older
    // one, and its explicit null unmarks a ticket that needs a change now. A result without the
    // field says nothing about it.
    ...(output.liveCheck || (output.liveCheck === null && ticket.liveCheck)
      ? { liveCheck: output.liveCheck }
      : {}),
    // ADR-0270: judged once; Andy's marks (or an earlier judgement) win, like the fields above.
    ...(ticket.postDeployCriteria === null && output.postDeployCriteria !== null
      ? {
          postDeployCriteria: onlyCriteria(
            output.postDeployCriteria,
            ticket.acceptanceCriteria.length > 0
              ? ticket.acceptanceCriteria
              : output.acceptanceCriteria,
          ),
        }
      : {}),
  };
}

/**
 * The marks that name one of `criteria` word for word (ADR-0270): a paraphrase drops, and so does a
 * criterion too long to tick; at most the field's cap.
 */
export function onlyCriteria(marks: readonly string[], criteria: readonly string[]): string[] {
  const wanted = new Set(marks.map((m) => m.trim()));
  return criteria
    .filter((c) => wanted.has(c.trim()) && canTickPostDeploy(c))
    .slice(0, POST_DEPLOY_CRITERIA_MAX);
}

/** Gaps Andy answered before this run was created; a later answer waits for its own run. */
export function answeredGaps(ticket: Ticket, run: Pick<Run, "createdAt">): Assumption[] {
  return ticket.refineAssumptions.filter(
    (a) =>
      a.status === "answered" &&
      (run.createdAt === null || (a.answeredAt !== null && a.answeredAt <= run.createdAt)),
  );
}

/**
 * How `sentBackReason` starts when Autopilot refines a not-ready ticket again (AI-924, ADR-0312):
 * the run may then rewrite the fields the Ready checklist misses (`readyRepairFills`).
 */
export const READY_REPAIR_PREFIX = "Autopilot refine: the Ready checklist still misses ";

/**
 * The `sentBackReason` for Autopilot's refine of a not-ready ticket (≤ 300 characters). Once its
 * task started, the reason names it (`runId`): only that task's result may repair the ticket, so a
 * marker left by a task that failed never lets a later refine rewrite fields.
 */
export function readyRepairReason(missing: readonly string[], runId: string | null = null): string {
  const tag = runId ? ` [${runId}]` : "";
  const text = `${READY_REPAIR_PREFIX}${missing.join(", ")}. Fill exactly those.`;
  const room = 300 - tag.length;
  return `${text.length <= room ? text : `${text.slice(0, room - 1)}…`}${tag}`;
}

/** Whether the ticket's `sentBackReason` names `runId` as Autopilot's repair refine. */
export const isReadyRepair = (sentBackReason: string | null, runId: string): boolean =>
  (sentBackReason?.startsWith(READY_REPAIR_PREFIX) ?? false) &&
  (sentBackReason?.endsWith(` [${runId}]`) ?? false);

/**
 * What a ready-repair refine writes beyond `refineFills` (AI-924): a size with its reason when the
 * reason is missing, and a feature's criteria when some aren't in EARS form and every proposed one
 * is. Nothing else is overwritten; Undo in the Autopilot log puts these back.
 */
export function readyRepairFills(ticket: Ticket, output: RefineOutput): TicketFields {
  return {
    ...(!ticket.sizeReason?.trim() && output.sizeReason.trim()
      ? { size: output.size, sizeReason: output.sizeReason }
      : {}),
    ...earsFills(ticket, output),
    sentBackReason: null,
  };
}

/**
 * A feature's criteria rewritten into EARS form (AI-818): refine owns that wording, so when some
 * criteria aren't in EARS form and every proposed one is, the proposed ones replace them. With the
 * same count but some proposals still not in EARS form, each non-EARS criterion takes its EARS
 * proposal one for one, only where the proposal shares its wording (AI-1045). A shorter proposal changes nothing; refine then asks (see
 * refine.md). The old wording stays in the ticket's history (the `fields_changed` event keeps
 * `from`).
 */
export function earsFills(ticket: Ticket, output: RefineOutput): TicketFields {
  const proposed = output.acceptanceCriteria.filter((c) => c.trim() !== "");
  const current = ticket.acceptanceCriteria.filter((c) => c.trim() !== "");
  if (ticket.type !== "feature" || current.every(isEars)) return {};
  // A proposal with fewer criteria than the ticket has would drop some: refine asks instead.
  const whole = proposed.length >= current.length && proposed.every(isEars);
  // AI-1045: the same count, one for one: each non-EARS criterion takes its EARS proposal and the
  // rest stay as written, so one proposal still not in EARS form no longer blocks the others.
  const merged =
    !whole && proposed.length === current.length
      ? current.map((c, i) => {
          const p = proposed[i] ?? c;
          return isEars(c) || !isEars(p) || !rewrites(p, i, current) ? c : p;
        })
      : null;
  const next = whole ? proposed : merged;
  if (!next || next.every((c, i) => c === current[i])) return {};
  return {
    acceptanceCriteria: next,
    // The marks refineFills matched against the old criteria, matched against the new ones.
    ...(ticket.postDeployCriteria === null && output.postDeployCriteria !== null
      ? { postDeployCriteria: onlyCriteria(output.postDeployCriteria, next) }
      : {}),
  };
}

/** EARS template words, which every rewrite shares, so they never count as a match. */
const EARS_WORDS = new Set([
  "when",
  "while",
  "where",
  "then",
  "shall",
  "the",
  "and",
  "app",
  "system",
]);

/** A word's rough stem ("drags", "dragged", "dragging" → "drag"), so a rewrite's tense still matches. */
const stem = (word: string): string => word.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1");

/** A criterion's content words, stemmed, for matching a rewrite to the criterion it rewrites. */
const wordsOf = (text: string): Set<string> =>
  new Set(
    (text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !EARS_WORDS.has(w)).map(stem),
  );

/** Shared words over the shorter text's words (0 when either has none). */
function overlap(a: Set<string>, b: Set<string>): number {
  const small = a.size <= b.size ? a : b;
  const large = small === a ? b : a;
  if (small.size === 0) return 0;
  return [...small].filter((w) => large.has(w)).length / small.size;
}

/** How much of a criterion's wording its rewrite must keep. */
const REWRITE_OVERLAP = 0.3;

/**
 * Whether `proposal` rewrites the criterion at `index` (AI-1045 review): it shares enough words
 * with it, and with no other criterion more, so a reordered proposal never replaces one criterion
 * with another's rewrite.
 */
function rewrites(proposal: string, index: number, current: readonly string[]): boolean {
  const words = wordsOf(proposal);
  const scores = current.map((c) => overlap(words, wordsOf(c)));
  const own = scores[index] ?? 0;
  return own >= REWRITE_OVERLAP && scores.every((s, j) => j === index || s < own);
}

/**
 * What a refine chat's apply writes (AI-436, ADR-0187): every proposed field, over the ticket's
 * own, since Andy read the proposal and applied it himself. The body only when one was proposed.
 */
export function refineChatFills(output: RefineOutput): TicketFields {
  return {
    type: output.type,
    size: output.size,
    sizeReason: output.sizeReason,
    ...scoreFills(null, output),
    outOfScope: output.outOfScope,
    touches: output.touches,
    acceptanceCriteria: output.acceptanceCriteria,
    ...(output.postDeployCriteria !== null
      ? { postDeployCriteria: onlyCriteria(output.postDeployCriteria, output.acceptanceCriteria) }
      : {}),
    ...(output.body ? { body: output.body } : {}),
  };
}

export type RefineApplied =
  | {
      summary: string;
      asked: number;
      /** Gaps recorded as assumptions. */ assumed?: number;
      notice?: string;
    }
  | { error: string };

/** The question line, context, choices and recommendation (AI-73); old readers keep `options`. */
const formatOf = (gap: RefineGap) => ({
  context: gap.context,
  choices: gap.options,
  recommendation: gap.recommendation,
});

const toQuestion = (gap: RefineGap): NewQuestion => ({
  text: gap.question,
  options: gap.options.map((o) => o.label),
  suggestedAnswer: gap.recommendation.answer,
  assumptions: [gap.assumption],
  urgency: gap.urgency,
  // AI-1015: kept so Autopilot can tell a question it may answer under the Tolerance.
  cost: gap.cost,
  ...formatOf(gap),
});

/** Checks a refine run's result and applies its outcome to the ticket (ADR-0075). */
export class RefineGate {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly now: () => Date,
  ) {}

  /**
   * Safe to replay after a crash: question and assumption ids derive from the run and children
   * are matched by title. Nothing is written for a malformed result, or for a ticket that left
   * Up next while the run was going (ADR-0073).
   */
  /** `searched`: the task's log shows a web search; findings without one name no real source. */
  async apply(run: Run, raw: unknown, { searched = false } = {}): Promise<RefineApplied> {
    const parsed = RefineOutput.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "result"}: ${i.message}`);
      log("WARNING", "refine result rejected", { runId: run.id, issues });
      return { error: `Its result was rejected (${issues.join("; ")}); nothing was written.` };
    }
    const output = { ...parsed.data, webFindings: searched ? parsed.data.webFindings : undefined };
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    if (!ticket) return { error: "The ticket is gone; nothing was written." };

    const written = (await this.tracker.listQuestions({ ticketId: ticket.id })).filter(
      (q) => q.runId === run.id,
    );
    const stillOpen = written.some(isOpen);
    // A replay after a crash. With questions still open it finishes the write below; once Andy
    // has answered them, or the last write already landed, there is nothing left to do.
    const finished =
      written.length > 0 ? !stillOpen : ticket.refineAssumptions.some((a) => a.runId === run.id);
    if (finished) {
      log("INFO", "refine result replayed", { runId: run.id, ticket: ticket.key });
      return { summary: output.summary, asked: written.length };
    }
    if (!stillOpen && (ticket.stage !== "backlog" || ticket.upNextRank === null)) {
      return this.late(run, ticket, output);
    }

    const focused = answeredGaps(ticket, run);
    if (focused.length > 0) return this.applyGaps(run, ticket, output, focused);
    if (output.outcome === "send_back") return this.sendBack(ticket, output);
    if (output.outcome === "split") return this.split(run, ticket, output);
    return this.applyGaps(run, ticket, output, []);
  }

  /**
   * Andy applies a refine chat's proposal (AI-436, ADR-0187): the usual outcome (`applyGaps`),
   * except that every proposed field is written over the ticket's own and the write is his.
   * `runId` is the chat run that handed the proposal back; question and assumption ids derive
   * from it, so applying the same proposal twice writes nothing twice. The caller checks the
   * ticket is still in the backlog (Ideas or Up next, ADR-0233).
   */
  async applyChat(
    ticket: Ticket,
    runId: string,
    output: RefineOutput,
    actor: EventActor,
  ): Promise<RefineApplied> {
    return this.applyGaps({ id: runId }, ticket, output, [], { overwrite: true, actor });
  }

  private late(run: Run, ticket: Ticket, output: RefineOutput): RefineApplied {
    const where = ticket.stage === "backlog" ? "Ideas" : ticket.stage;
    log("INFO", "refine finished after its ticket left Up next", {
      runId: run.id,
      where,
      dropped: output.gaps.length,
    });
    const unasked = output.gaps.map((g) => `- ${g.question}`).join("\n");
    return {
      summary: output.summary,
      asked: 0,
      notice: `The ticket moved to ${where} before refine finished, so its result was not applied.${unasked ? `\nGaps it found:\n${unasked}` : ""}`,
    };
  }

  /** Too vague: back to Ideas with the reason, and nothing else changes. */
  private async sendBack(ticket: Ticket, output: RefineOutput): Promise<RefineApplied> {
    await this.toIdeas(ticket, output.reason, webFindingFills(ticket, output));
    return { summary: output.summary, asked: 0, notice: `Back to Ideas: ${output.reason}` };
  }

  /**
   * Too big: children land under the same epic, in Up next in the parent's place (AI-1080) or in
   * Ideas when an agent made the parent. A split epic goes back to Ideas with the links; any other
   * parent closes as Cancelled with them (AI-1085).
   * An epic's children land under the epic itself, with `touches` and with `blockedBy` naming
   * the sibling keys its indexes point at (AI-115); a non-epic's ignore both and take the parent's `blockedBy`.
   */
  private async split(run: Run, ticket: Ticket, output: RefineOutput): Promise<RefineApplied> {
    const epic = ticket.type === "epic";
    const parentId = epic ? ticket.id : ticket.parentId;
    const since = run.createdAt ?? ticket.createdAt;
    const all = await this.tracker.listTickets(ticket.projectId);
    const existing = all.filter((t) => t.createdAt >= since && t.parentId === parentId);
    // An epic refined again keeps the stories it already has: a child whose title matches one
    // (an earlier split's, or Andy's) is that story, not a new one, and its blockers stay as set.
    const earlier = epic
      ? all.filter((t) => t.parentId === ticket.id && !t.archived && t.stage !== "cancelled")
      : [];
    const sameTitle = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const actor = `agent:${run.id}`;
    // A replay finds what this run already created, by its own `created` event; a same-titled
    // ticket Andy made meanwhile isn't adopted. Taken from the pool so duplicate titles both stay.
    const pool: Ticket[] = [];
    for (const t of existing) {
      const [created] = await this.tracker.listEvents(t.projectId, t.id);
      if (created?.actor === actor) pool.push(t);
    }
    const made: Ticket[] = [];
    const kept = new Set<string>();
    for (const child of output.children) {
      const at = pool.findIndex((t) => t.title === child.title);
      const mine = at >= 0 ? pool.splice(at, 1)[0] : undefined;
      const had = mine
        ? undefined
        : earlier.find((t) => sameTitle(t.title, child.title) && !made.some((m) => m.id === t.id));
      if (had) kept.add(had.id);
      made.push(
        mine ??
          had ??
          (await this.tracker.createTicket(
            ticket.projectId,
            {
              title: child.title,
              body: child.body,
              parentId,
              // A split non-epic's pieces wait on what it waited on (AI-1085).
              ...(epic ? { touches: child.touches } : { blockedBy: ticket.blockedBy }),
            },
            actor,
          )),
      );
    }
    const keys = made.map((t) => t.key);
    const fresh = made.filter((t) => !kept.has(t.id));
    await passFindings(this.tracker, ticket, output, fresh);
    if (epic) await linkSiblingBlockers(this.tracker, output.children, made, kept, actor);
    const upNext = await splitToUpNext(this.tracker, ticket);
    if (upNext) {
      await takeParentsPlace(this.tracker, ticket, all, fresh, this.now());
    }
    if (epic) await this.toIdeas(ticket, null);
    else await closeSplitParent(this.tracker, ticket, all, keys, output.reason);
    log("INFO", "refine split a ticket", {
      ticket: ticket.key,
      children: keys,
      epic,
      kept: kept.size,
      upNext,
    });
    const already = made.filter((t) => kept.has(t.id)).map((t) => t.key);
    const where = upNext ? "in Up next" : "in Ideas";
    return {
      summary: output.summary,
      asked: 0,
      notice: `Split into ${keys.join(", ")} (${where}); ${ticket.key} ${epic ? "back to Ideas" : "cancelled"}: ${output.reason}${
        already.length > 0
          ? ` (${already.join(", ")} already existed and were kept as they are)`
          : ""
      }`,
    };
  }

  /**
   * Nothing to ask and still not ready: another run would learn nothing new, so Andy decides.
   * ADR-0189: open questions are the ask; with none, the missing fields are.
   */
  private readinessFlag(readyNow: boolean, open: number, missing: readonly string[]) {
    if (readyNow) return { needsAttention: false as const };
    if (open > 0) return questionsFlag(true, this.now());
    return {
      needsAttention: true as const,
      needsYouReason: systemReasonOf(
        "not_ready",
        `Refine has nothing more to ask, but the Ready checklist still misses: ${missing.join(", ")}.`,
        this.now(),
      ),
    };
  }

  private async toIdeas(
    ticket: Ticket,
    sentBackReason: string | null,
    fills: TicketFields = {},
  ): Promise<void> {
    await this.write(ticket, {
      ...fills,
      upNextRank: null,
      upNextAt: null,
      needsAttention: false,
      sentBackReason,
    });
  }

  /**
   * The usual outcome: fill empty fields, record assumptions, ask what's left, and move to Ready
   * when nothing is open and the Ready checklist is met. A re-refine (`focused` non-empty)
   * looks only at Andy's answered gaps: it fills nothing and acts on at most one new gap.
   */
  private async applyGaps(
    run: Pick<Run, "id">,
    ticket: Ticket,
    output: RefineOutput,
    focused: Assumption[],
    chat: { overwrite: true; actor: EventActor } | null = null,
  ): Promise<RefineApplied> {
    const refocus = focused.length > 0;
    const gaps = refocus ? output.gaps.slice(0, 1) : output.gaps;
    const plan = planGaps(gaps, await this.room(ticket, run.id));
    const at = this.now().toISOString();
    const assumptions = plan.assumptions.map(({ gap, demotedBy }, i): Assumption => ({
      id: `${run.id}-a${i + 1}`,
      text: gap.assumption,
      question: gap.question,
      options: gap.options.map((o) => o.label),
      ...formatOf(gap),
      cost: gap.cost,
      confidence: gap.confidence,
      demotedBy,
      runId: run.id,
      status: "assumed",
      questionId: null,
      answeredAt: null,
      settledBy: null,
      createdAt: at,
    }));
    const settled = new Set(focused.map((a) => a.id));
    const refineAssumptions = [
      ...ticket.refineAssumptions.map((a) =>
        settled.has(a.id) ? { ...a, status: "settled" as const, settledBy: run.id } : a,
      ),
      ...assumptions.filter((a) => !ticket.refineAssumptions.some((b) => b.id === a.id)),
    ];
    if (plan.questions.length > 0) {
      await this.tracker.askQuestions(
        ticket.projectId,
        ticket.id,
        plan.questions.map(toQuestion),
        `agent:${run.id}`,
        run.id,
      );
    }
    const repair = !refocus && !chat && isReadyRepair(ticket.sentBackReason, run.id);
    const fills = refocus
      ? {}
      : chat
        ? refineChatFills(output)
        : {
            ...refineFills(ticket, output),
            ...earsFills(ticket, output),
            ...(repair ? readyRepairFills(ticket, output) : {}),
          };
    const open = (await this.tracker.listQuestions({ ticketId: ticket.id, status: "open" })).length;
    const dor = checkDor({ ...ticket, ...fills, refineAssumptions } as Ticket, open);
    const readyNow = open === 0 && dor.met;
    // AI-1253: a ticket a build can't wholly edit stays the agent's; the notice says auto-build waits.
    const denied =
      refocus || ticket.type === "epic" ? [] : deniedTouches(fills.touches ?? ticket.touches);
    // ADR-0164: an epic's stage follows its tickets, so refine never moves it.
    const toReady = readyNow && ticket.type !== "epic";
    const flag = this.readinessFlag(readyNow, open, dor.missing);
    await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      {
        fields: {
          ...fills,
          ...webFindingFills(ticket, output),
          refineAssumptions,
          ...flag,
          dorStatus: dor.met ? "met" : "not_met",
        },
        ...(toReady
          ? {
              stage: { to: "ready" as const, forced: false, reason: "Refine found nothing to ask" },
            }
          : {}),
      },
      chat?.actor ?? "system",
    );
    const notices = [capNotice(assumptions)];
    if (readyNow && denied.length > 0) notices.push(deniedPathsNote(denied));
    if (open === 0 && !dor.met) {
      notices.push(`The Ready checklist still misses: ${dor.missing.join(", ")}.`);
    }
    if (assumptions.length > 0)
      notices.push(`Recorded ${countOf(assumptions.length, "assumption")}.`);
    const notice = notices.filter(Boolean).join("\n\n");
    return {
      summary: output.summary,
      asked: plan.questions.length,
      assumed: assumptions.length,
      ...(notice ? { notice } : {}),
    };
  }

  /**
   * Asks a ticket's held gaps (AI-75, ADR-0087) as far as the caps allow now; the refine
   * dispatcher calls it on every dispatch event, so there is no timer. It claims first: the
   * ticket write (with `ifUpdatedAt`) marks each gap `promoted` with a question id derived from
   * `<assumption id>-h<try>`, so of two overlapping events only one wins, and only then asks. A
   * claim whose ask was lost (a crash) is asked on the next call with the same id; asking is
   * idempotent per id. The questions count against the daily cap like refine's own. Returns how
   * many it claimed or re-asked.
   */
  async askHeld(ticket: Ticket): Promise<number> {
    if (ticket.stage !== "backlog" || ticket.upNextRank === null) return 0;
    const mine = await this.tracker.listQuestions({ ticketId: ticket.id });
    const exists = new Set(mine.map((q) => q.id));
    // Claimed earlier, never asked: re-ask with the claimed id, no new slot.
    const lost = heldClaims(ticket).filter((a) => !exists.has(a.questionId));
    const claims = await this.claimHeld(ticket, mine, lost.length);
    const asking = [...lost, ...claims];
    for (const a of asking) {
      const runId = (a.questionId ?? "").replace(/-q1$/, "");
      await this.tracker.askQuestions(
        ticket.projectId,
        ticket.id,
        [assumptionQuestion(a)],
        "system",
        runId,
      );
    }
    if (asking.length > 0) {
      log("INFO", "held gaps asked", {
        ticket: ticket.key,
        claimed: claims.length,
        reasked: lost.length,
      });
    }
    return asking.length;
  }

  /**
   * Marks as many held gaps `promoted` as the caps allow, in one conditional write. `pending`
   * claims (asked in this call, not yet stored) take their slots first.
   */
  private async claimHeld(
    ticket: Ticket,
    mine: readonly Question[],
    pending: number,
  ): Promise<Assumption[]> {
    const held = heldGaps(ticket);
    if (held.length === 0) return [];
    const room = await this.room(ticket, null);
    const slots =
      Math.min(
        MAX_OPEN_QUESTIONS_PER_TICKET - room.openOnTicket,
        room.dailyCap - room.openedToday,
      ) - pending;
    if (slots <= 0) return [];
    const claimed = new Map<string, string>();
    for (const a of held.slice(0, slots)) {
      // Each try gets its own id: a withdrawn one (the ticket left Up next) keeps its id.
      const tries = mine.filter((q) => q.runId?.startsWith(`${a.id}-h`)).length;
      claimed.set(a.id, runQuestionId(`${a.id}-h${tries + 1}`, 0));
    }
    const refineAssumptions = ticket.refineAssumptions.map((a) => {
      const questionId = claimed.get(a.id);
      return questionId ? { ...a, status: "promoted" as const, questionId } : a;
    });
    try {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: questionsReason(this.now()),
            dorStatus: "not_met",
            refineAssumptions,
          },
          ifUpdatedAt: ticket.updatedAt,
        },
        "system",
      );
    } catch (err) {
      if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      // Another event or edit got there first; the next dispatch event looks again.
      log("INFO", "held gaps not claimed: the ticket changed", { ticket: ticket.key });
      return [];
    }
    return refineAssumptions.filter((a) => claimed.has(a.id));
  }

  /**
   * Refine's questions the project may still ask today (AI-1040): the daily cap less those asked
   * in the window, read once per dispatch event instead of once per Up next ticket.
   */
  async dailyRoom(projectId: string): Promise<number> {
    const since = new Date(this.now().getTime() - QUESTION_CAP_WINDOW_MS).toISOString();
    const [project, today] = await Promise.all([
      this.tracker.getProject(projectId),
      this.tracker.listQuestions({ projectId, createdSince: since }),
    ]);
    const asked = today.filter((q) => q.runId !== null).length;
    return (project?.dailyQuestionCap ?? 0) - asked;
  }

  /** How much room the caps leave, not counting this run's own questions (a replay). */
  private async room(ticket: Ticket, runId: string | null): Promise<CapRoom> {
    const since = new Date(this.now().getTime() - QUESTION_CAP_WINDOW_MS).toISOString();
    // AI-949: the ticket's open questions and the project's last day of questions, not every
    // question the project ever had (about 840 documents on each dispatch while one was held).
    const [project, openOnTicket, today] = await Promise.all([
      this.tracker.getProject(ticket.projectId),
      this.tracker.listQuestions({
        projectId: ticket.projectId,
        ticketId: ticket.id,
        status: "open",
      }),
      this.tracker.listQuestions({ projectId: ticket.projectId, createdSince: since }),
    ]);
    const notThisRun = (q: { runId: string | null }) => runId === null || q.runId !== runId;
    return {
      openOnTicket: openOnTicket.filter(notThisRun).length,
      // Refine's own questions: one Andy asked or promoted is his to spend.
      openedToday: today.filter((q) => notThisRun(q) && q.runId !== null).length,
      dailyCap: project?.dailyQuestionCap ?? 0,
    };
  }

  private async write(ticket: Ticket, fields: TicketFields): Promise<void> {
    await this.tracker.updateTicket(ticket.projectId, ticket.id, { fields }, "system");
  }
}

const isOpen = (q: { status: string }) => q.status === "open";

/** Held gaps already claimed as questions (`<assumption id>-h<try>`, ADR-0087). */
export function heldClaims(
  ticket: Pick<Ticket, "refineAssumptions">,
): (Assumption & { questionId: string })[] {
  return ticket.refineAssumptions.filter(
    (a): a is Assumption & { questionId: string } =>
      a.status === "promoted" && a.questionId?.startsWith(`${a.id}-h`) === true,
  );
}

/** An assumption as a question, in the words refine wrote for it (ADR-0075, AI-73). */
export function assumptionQuestion(a: Assumption): NewQuestion {
  return {
    text: a.question,
    options: a.options,
    suggestedAnswer: a.recommendation?.answer ?? a.text.slice(0, REFINE_LIMITS.option),
    assumptions: [a.text],
    cost: a.cost,
    context: a.context,
    choices: a.choices,
    recommendation: a.recommendation,
  };
}

function capNotice(assumptions: Assumption[]): string {
  const demoted = assumptions.filter((a) => a.demotedBy);
  if (demoted.length === 0) return "";
  const which = capWords(demoted);
  const held = heldGaps({ refineAssumptions: demoted }).length;
  const holds =
    held > 0
      ? ` ${held} of them would be costly to get wrong, so the ticket waits: each is asked when the cap allows, or promote or accept it.`
      : "";
  return `Reached ${which}: ${countOf(demoted.length, "gap")} became ${demoted.length === 1 ? "an assumption" : "assumptions"}. Promote one to ask about it.${holds}`;
}
