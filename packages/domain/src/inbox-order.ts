import { Stage, type Question, type Ticket, type WaitingMergeState } from "@andy/contracts";
import { isHaltingMerge, isReadyMerge } from "./critical-blockers";
import { checkDor } from "./dor";
import { handChecksOf, isHandCheck, type InboxHandChecks } from "./hand-checks";
import { mergeSiblingQuestions, siblingsOf } from "./merged-questions";
import type { WaitingBehind } from "./needs-you-decisions-behind";
import { groupRank, needsYouGroupOf, type NeedsYouGroup } from "./needs-you-group";
import { rolloutOf, rolloutProject, type InboxRollout } from "./needs-you-rollouts";
import {
  blockerRoutine,
  emptyRoutine,
  needsYouSummary,
  routineClusterOf,
  type RoutineCluster,
} from "./needs-you-summary";

const STAGES: readonly Stage[] = Stage.options;

/** Inbox order within a ticket: high urgency first, then oldest first. */
export function sortQuestions(questions: readonly Question[]): Question[] {
  const weight = { high: 0, normal: 1, low: 2 } as const;
  return [...questions].sort(
    (a, b) => weight[a.urgency] - weight[b.urgency] || a.createdAt.localeCompare(b.createdAt),
  );
}

/**
 * The viewer's inbox from `GET /api/needs-you` (or MCP `list_needs_me`; one order everywhere, AI-40): open questions, then flagged tickets that have
 * no open question (a ticket with questions is already shown through them). The API decides which
 * tickets are flagged, so the flag's name stays out of the UI. Counts are per ticket (`waitingCounts`).
 * `waitingBehind`: the open tickets each flagged one holds up; a hand check with one keeps its own
 * row (AI-1511).
 */
export type NeedsYou = {
  questions: Question[];
  tickets: Ticket[];
  waitingBehind?: WaitingBehind;
};

/**
 * `questions`: the ones the inbox lists, a merged question once (AI-1055: its siblings are under
 * `alsoAsked`, keyed by the shown question's id); a sibling ticket whose only open questions are
 * merged into another ticket's has no card of its own, so the counts follow the rows.
 */
export function inboxItems(data: NeedsYou, projectId?: string) {
  const inScope = <T extends { projectId: string }>(items: T[]) =>
    projectId ? items.filter((i) => i.projectId === projectId) : items;
  const withQuestions = new Set(data.questions.map((q) => q.ticketId));
  const { alsoAsked, folded } = mergeSiblingQuestions(
    data.questions,
    new Map(data.tickets.map((t) => [t.id, t])),
  );
  return {
    questions: inScope(data.questions.filter((q) => !folded.has(q.id))),
    flagged: inScope(data.tickets.filter((t) => !withQuestions.has(t.id))),
    alsoAsked,
  };
}

/**
 * Anything else in the inbox with an action of its own: one row each, in its project. A row of no
 * project (a global config change) counts only in the all-projects total.
 */
type Waiting = readonly { projectId: string | null; epicId?: string }[];

/**
 * The inbox's rows that aren't tickets (AI-539: each has its own action, so each counts).
 * `decisions`: epic breakdowns, plan changes and reviews waiting (AI-478);
 * a waiting breakdown names its `epicId`, and that epic's own card is folded into it (AI-535);
 * `alerts`: security alert rows, one per repo and package, and repos that couldn't be checked
 * (AI-514); `merges`: PRs waiting for Andy's merge, the To merge list (AI-872: counted in their
 * `merge` group and `merges`, never in the total); `configProposals`: pending config changes;
 * `epicsToBreakDown`: a new project's epics with no stories yet (AI-430); `reviews`: review types
 * gone stale, failed or with high/critical findings open over 7 days (AI-591); `blockers`: halting
 * blockers with no row of their own (AI-901, `criticalBlockers`), a global one with no project.
 * A merge whose PR fixes a red default branch or a failed deploy counts under `critical`.
 */
export interface WaitingParts {
  decisions?: Waiting;
  alerts?: Waiting;
  reviews?: Waiting;
  merges?: Waiting;
  configProposals?: Waiting;
  epicsToBreakDown?: Waiting;
  /** `cause`: a GitHub limit row is routine (AI-917, `blockerRoutine`). */
  blockers?: readonly { projectId: string | null; cause?: string }[];
  /** AI-778: one row per project with weekly-review section proposals waiting. */
  sectionProposals?: Waiting;
}

/**
 * What waits on the viewer: in total (header, sidebar, inbox heading, What's next) and per project
 * (picker). One inbox card = one ticket, however many questions it holds (AI-347); `stale` is the
 * part of `tickets` whose ticket is Done, listed last. Every other inbox row with an action counts
 * once (`WaitingParts`, AI-539), so the number never reads lower than the rows Andy sees; To
 * merge rows (AI-872) are outside it.
 */
export function waitingCounts(
  data: NeedsYou,
  parts: Omit<WaitingParts, "merges"> & {
    merges?: readonly {
      projectId: string | null;
      ticketTitle?: string;
      state?: WaitingMergeState | undefined;
    }[];
  } = {},
) {
  // One entry per inbox row: a ticket's card, a rollout's (AI-1058) or a project's hand checks'
  // (AI-1511), as the inbox lists them.
  const listed = inboxCards(data);
  const cards = new Map<string, InboxCard>();
  for (const c of [...listed.active, ...listed.stale]) cards.set(c.ticketId, c);
  // AI-535: an epic whose breakdown waits is one row, the breakdown's, questions and all.
  for (const d of parts.decisions ?? []) if (d.epicId) cards.delete(d.epicId);
  const byProject = new Map<string, number>();
  const add = (projectId: string) => byProject.set(projectId, (byProject.get(projectId) ?? 0) + 1);
  // AI-683: the same rows per kind of ask, as the inbox's group headings count them.
  const byGroup = emptyGroups();
  const byProjectGroup = new Map<string, Record<NeedsYouGroup, number>>();
  /** `inTotal`: false for a rollout row's other projects (AI-1058), counted in theirs only. */
  const addTo = (projectId: string | null, group: NeedsYouGroup, inTotal = true) => {
    if (inTotal) byGroup[group]++;
    if (projectId === null) return;
    const counts = byProjectGroup.get(projectId) ?? emptyGroups();
    counts[group]++;
    byProjectGroup.set(projectId, counts);
  };
  // AI-923: the same rows per routine cluster, for the summary (none: the row needs judgement).
  const byRoutine = emptyRoutine();
  const byProjectRoutine = new Map<string, Record<RoutineCluster, number>>();
  const addRoutine = (projectId: string | null, cluster: RoutineCluster | null) => {
    if (cluster === null) return;
    byRoutine[cluster]++;
    if (projectId === null) return;
    const counts = byProjectRoutine.get(projectId) ?? emptyRoutine();
    counts[cluster]++;
    byProjectRoutine.set(projectId, counts);
  };
  let stale = 0;
  for (const card of cards.values()) {
    // Stale cards are listed last under their own heading, not in a group (AI-683).
    if (isStale(card.ticket)) {
      add(card.projectId);
      stale++;
      addRoutine(card.projectId, "stale");
      continue;
    }
    // AI-1058: a rollout row counts once in the total and once in each of its projects.
    // Each project's part goes under its own card's group, as that project's inbox lists it.
    for (const [i, p] of rowParts(card).entries()) {
      add(p.projectId);
      addTo(p.projectId, p.group, i === 0);
    }
    // A rollout row has no cluster (`cardCluster`), so a routine one always has one project.
    addRoutine(card.projectId, cardCluster(card));
  }
  const decisions = parts.decisions ?? [];
  const alerts = parts.alerts ?? [];
  // AI-1578: a PR being updated from main is listed but waits for nothing from Andy.
  const merges = (parts.merges ?? []).filter(isReadyMerge);
  const configProposals = parts.configProposals ?? [];
  const epicsToBreakDown = parts.epicsToBreakDown ?? [];
  const reviews = parts.reviews ?? [];
  const blockers = parts.blockers ?? [];
  const sectionProposals = parts.sectionProposals ?? [];
  // AI-872: a PR waiting for Andy's merge is a To merge row, outside the Needs-you number; one that
  // fixes a red default branch or a failed deploy blocks all work, so it counts under `critical`.
  const halting = merges.filter(
    (r) => r.ticketTitle !== undefined && isHaltingMerge({ ticketTitle: r.ticketTitle }),
  );
  const rest = [
    ...blockers,
    ...decisions,
    ...alerts,
    ...reviews,
    ...halting,
    ...configProposals,
    ...epicsToBreakDown,
    ...sectionProposals,
  ];
  for (const r of rest) if (r.projectId !== null) add(r.projectId);
  for (const r of merges) addTo(r.projectId, halting.includes(r) ? "critical" : "merge");
  for (const r of blockers) {
    addTo(r.projectId, "critical");
    addRoutine(r.projectId, blockerRoutine(r.cause));
  }
  for (const r of [...decisions, ...configProposals, ...epicsToBreakDown, ...sectionProposals])
    addTo(r.projectId, "decide");
  for (const r of [...alerts, ...reviews]) addTo(r.projectId, "security");
  for (const r of configProposals) addRoutine(r.projectId, "config_proposals");
  for (const r of epicsToBreakDown) addRoutine(r.projectId, "epics_to_break_down");
  return {
    total: cards.size + rest.length,
    tickets: cards.size,
    stale,
    decisions: decisions.length,
    alerts: alerts.length,
    reviews: reviews.length,
    merges: merges.length,
    configProposals: configProposals.length,
    epicsToBreakDown: epicsToBreakDown.length,
    blockers: blockers.length,
    sectionProposals: sectionProposals.length,
    byGroup,
    byProject,
    byProjectGroup,
    byRoutine,
    byProjectRoutine,
  };
}

/** The viewer's count in one scope: every project's total, or one project's. */
export const countIn = (counts: ReturnType<typeof waitingCounts>, projectId?: string) =>
  projectId ? (counts.byProject.get(projectId) ?? 0) : counts.total;

/** One group's count in one scope (AI-683): its inbox heading's number. */
export const groupCountIn = (
  counts: ReturnType<typeof waitingCounts>,
  group: NeedsYouGroup,
  projectId?: string,
) => (projectId ? (counts.byProjectGroup.get(projectId)?.[group] ?? 0) : counts.byGroup[group]);

/**
 * The Needs-you summary in one scope (AI-923): every project's, or one project's. Its two parts add
 * up to `countIn` for the same scope.
 */
export const summaryIn = (counts: ReturnType<typeof waitingCounts>, projectId?: string) =>
  needsYouSummary(
    projectId
      ? {
          total: counts.byProject.get(projectId) ?? 0,
          byGroup: counts.byProjectGroup.get(projectId) ?? emptyGroups(),
          byRoutine: counts.byProjectRoutine.get(projectId) ?? emptyRoutine(),
        }
      : counts,
  );

const emptyGroups = (): Record<NeedsYouGroup, number> => ({
  critical: 0,
  merge: 0,
  decide: 0,
  act: 0,
  security: 0,
  failed: 0,
  platform: 0,
});

/**
 * One inbox card: a ticket with its open questions (most urgent first), or a flagged ticket with
 * none. `ticket` is missing only if the API listed a question without its ticket. `group`: the
 * kind of ask it is (AI-683, `needsYouGroupOf`). `alsoAsked` (AI-1055): per question on the card that
 * sibling tickets of its epic ask too, those sibling questions and their tickets; answering it
 * with `siblings` records the answer on each.
 */
export type InboxCard = {
  ticketId: string;
  projectId: string;
  ticket: Ticket | undefined;
  questions: Question[];
  group: NeedsYouGroup;
  alsoAsked?: Record<string, { question: Question; ticket: Ticket | undefined }[]>;
  /**
   * AI-1058: two or more projects' tickets of one platform rollout, folded into this card (the
   * first of them in inbox order): each project, its ticket and why it waits, this one's first.
   */
  rollout?: InboxRollout;
  /**
   * AI-1511: two or more hand checks builds left in this project, folded into this card (the first
   * of them in inbox order): every one's ticket, this one's first.
   */
  handChecks?: InboxHandChecks;
};

/**
 * A card's routine cluster (AI-923), or null when it needs judgement. A rollout row is never
 * routine: settling it in one click would settle only its first project's ticket.
 */
export const cardCluster = (card: InboxCard): RoutineCluster | null =>
  card.rollout ? null : routineClusterOf(card.ticket, card.questions.length);

/**
 * The projects a card's row stands for, each once with its own card's group: the card's own, or
 * each of a rollout row's (AI-1058), the row's first card first.
 */
function rowParts(card: InboxCard): { projectId: string; group: NeedsYouGroup }[] {
  if (!card.rollout)
    return [
      { projectId: card.projectId, group: needsYouGroupOf(card.ticket, card.questions.length) },
    ];
  const seen = new Set<string>();
  return card.rollout.projects.filter((p) => !seen.has(p.projectId) && seen.add(p.projectId));
}

/** Done, Cancelled or archived: nothing will build it, so its questions are listed last. */
export const isStale = (t: Ticket | undefined) =>
  !!t && (t.archived || t.stage === "done" || t.stage === "cancelled");

const URGENCY = { high: 0, normal: 1, low: 2 } as const;

/**
 * Which cards come first: the kind of ask (AI-683: merges and answers before failed work), then
 * answers that unblock work soonest (AI-30).
 * 0. Backlog tickets whose only Definition of Ready gap is their questions: answering moves
 *    them to Ready.
 * 1. Tickets already past Backlog (a question there holds up work in flight).
 * 2. Other Backlog tickets (they need more refinement after the answers).
 * 3. Questions whose ticket the API didn't return.
 */
function tier(t: Ticket | undefined): number {
  if (!t) return 3;
  if (t.stage !== "backlog") return 1;
  return checkDor(t, 0).met ? 0 : 2;
}

/** Questions are sorted most urgent first, so the first one sets the card's urgency. */
const topUrgency = (card: InboxCard) => URGENCY[card.questions[0]?.urgency ?? "low"];

function compareCards(a: InboxCard, b: InboxCard): number {
  const stageIndex = (c: InboxCard) => (c.ticket ? STAGES.indexOf(c.ticket.stage) : STAGES.length);
  const rank = (c: InboxCard) => c.ticket?.rank ?? "";
  return (
    groupRank(a.group) - groupRank(b.group) ||
    tier(a.ticket) - tier(b.ticket) ||
    stageIndex(a) - stageIndex(b) ||
    rank(a).localeCompare(rank(b)) ||
    topUrgency(a) - topUrgency(b)
  );
}

/**
 * The inbox as ticket cards in priority order, split into active and stale (listed last).
 * AI-1058: active cards of one platform rollout fold into one row (`foldRollouts`), and AI-1511: a
 * project's hand checks into another (`foldHandChecks`); `fold: false` keeps one card per ticket,
 * for readers that need every ticket (the API's question order).
 */
export function inboxCards(data: NeedsYou, projectId?: string, opts: { fold?: boolean } = {}) {
  const { questions, flagged, alsoAsked } = inboxItems(data, projectId);
  const tickets = new Map(data.tickets.map((t) => [t.id, t]));
  const cards = new Map<string, InboxCard>();
  for (const q of questions) {
    const card = cards.get(q.ticketId) ?? {
      ticketId: q.ticketId,
      projectId: q.projectId,
      ticket: tickets.get(q.ticketId),
      questions: [],
      group: "decide",
      alsoAsked: {},
    };
    card.questions.push(q);
    const siblings = alsoAsked.get(q.id);
    if (siblings && card.alsoAsked)
      card.alsoAsked[q.id] = siblings.map((s) => ({
        question: s,
        ticket: tickets.get(s.ticketId),
      }));
    cards.set(q.ticketId, card);
  }
  for (const t of flagged)
    cards.set(t.id, {
      ticketId: t.id,
      projectId: t.projectId,
      ticket: t,
      questions: [],
      group: needsYouGroupOf(t, 0),
    });

  for (const card of cards.values()) card.questions = sortQuestions(card.questions);
  const sorted = [...cards.values()].sort(compareCards);
  const active = sorted.filter((c) => !isStale(c.ticket));
  return {
    active:
      opts.fold === false ? active : foldHandChecks(foldRollouts(active), data.waitingBehind ?? {}),
    stale: sorted.filter((c) => isStale(c.ticket)),
  };
}

/**
 * One row per platform rollout (AI-1058): the first card of each rollout, in inbox order, keeps
 * its place and lists every project's ticket; the other cards of that rollout leave the list.
 * A rollout with one card stays a plain card. Only cards with no open question fold, and only
 * one per project: a question stays on its own card, where it can be answered, and a project's
 * second ticket of one rollout stays its own row, so "N projects" counts projects.
 */
function foldRollouts(cards: InboxCard[]): InboxCard[] {
  const byKey = new Map<string, InboxCard[]>();
  for (const c of cards) {
    const ref = rolloutOf(c.ticket);
    if (!ref || c.questions.length > 0) continue;
    const group = byKey.get(ref.key) ?? [];
    if (!group.some((g) => g.projectId === c.projectId)) byKey.set(ref.key, [...group, c]);
  }
  const folded = new Set<InboxCard>();
  const leads = new Map<InboxCard, InboxCard>();
  for (const group of byKey.values()) {
    const [first, ...rest] = group;
    const ref = rolloutOf(first?.ticket);
    if (!first || !ref || rest.length === 0) continue;
    leads.set(first, { ...first, rollout: { ...ref, projects: group.map(rolloutProject) } });
    for (const c of rest) folded.add(c);
  }
  return cards.filter((c) => !folded.has(c)).map((c) => leads.get(c) ?? c);
}

/**
 * One row per project for the hand checks builds left (AI-1511): the first, in inbox order, keeps
 * its place and holds every one's ticket; the others leave the list. A project's only hand check
 * stays a plain card, and so does one that holds up an open ticket (`behind`).
 */
function foldHandChecks(cards: InboxCard[], behind: WaitingBehind): InboxCard[] {
  const byProject = new Map<string, Ticket[]>();
  for (const { group, rollout, questions, ticket } of cards) {
    // `act` is a step for him; a halting flag is `critical` and always keeps its own row.
    if (group !== "act" || rollout || questions.length > 0 || !ticket) continue;
    if (!isHandCheck(ticket) || (behind[ticket.id] ?? []).length > 0) continue;
    byProject.set(ticket.projectId, [...(byProject.get(ticket.projectId) ?? []), ticket]);
  }
  const leads = new Map<string, InboxHandChecks>();
  const folded = new Set<string>();
  for (const tickets of byProject.values()) {
    const [first, ...rest] = tickets;
    if (!first || rest.length === 0) continue;
    leads.set(first.id, handChecksOf(tickets));
    for (const t of rest) folded.add(t.id);
  }
  return cards
    .filter((c) => !folded.has(c.ticketId))
    .map((c) => {
      const handChecks = leads.get(c.ticketId);
      return handChecks ? { ...c, handChecks } : c;
    });
}

/**
 * The inbox right after a question is answered, before the refetch lands: the question leaves,
 * and its ticket too once nothing on it is open (the API clears the flag the same way).
 * `siblings` (AI-1055): the answer settled its merged question, so its sibling questions leave too.
 */
export function withoutQuestion<T extends NeedsYou>(
  data: T,
  questionId: string,
  siblings = false,
): T {
  const answered = data.questions.find((q) => q.id === questionId);
  if (!answered) return data;
  const gone = new Set([questionId]);
  if (siblings) {
    const merged = mergeSiblingQuestions(
      data.questions,
      new Map(data.tickets.map((t) => [t.id, t])),
    );
    for (const q of siblingsOf(questionId, merged, data.questions)) gone.add(q.id);
  }
  const left = data.questions.filter((q) => !gone.has(q.id));
  const settled = new Set(data.questions.filter((q) => gone.has(q.id)).map((q) => q.ticketId));
  const stillOpen = new Set(left.map((q) => q.ticketId));
  // The rest of the read (AI-218's waiting merges) stays as it was.
  return {
    ...data,
    questions: left,
    tickets: data.tickets.filter((t) => !settled.has(t.id) || stillOpen.has(t.id)),
  };
}
