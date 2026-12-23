import { Stage, type Question, type Ticket } from "@andy/contracts";
import { isHaltingMerge } from "./critical-blockers";
import { checkDor } from "./dor";
import { mergeSiblingQuestions, siblingsOf } from "./merged-questions";
import { groupRank, needsYouGroupOf, type NeedsYouGroup } from "./needs-you-group";
import {
  blockerRoutine,
  emptyRoutine,
  needsYouSummary,
  routineClusterOf,
  type RoutineCluster,
} from "./needs-you-summary";
import {
  rolloutCause,
  rolloutId,
  rolloutOf,
  type RolloutMember,
  type RolloutRef,
} from "./needs-you-rollouts";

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
 */
export type NeedsYou = { questions: Question[]; tickets: Ticket[] };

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
 * (picker). One inbox card = one ticket, however many questions it holds (AI-347), and a platform
 * rollout's tickets are one row (AI-1058: once in all projects, once in each project); `stale` is the
 * part of `tickets` whose ticket is Done, listed last. Every other inbox row with an action counts
 * once (`WaitingParts`, AI-539), so the number never reads lower than the rows Andy sees; To
 * merge rows (AI-872) are outside it.
 */
export function waitingCounts(
  data: NeedsYou,
  parts: Omit<WaitingParts, "merges"> & {
    merges?: readonly { projectId: string | null; ticketTitle?: string }[];
  } = {},
) {
  const { questions, flagged } = inboxItems(data);
  const tickets = new Map(data.tickets.map((t) => [t.id, t]));
  // One entry per inbox card: the ticket a question is on, or the flagged ticket itself.
  const cards = new Map<string, string>();
  for (const q of questions) cards.set(q.ticketId, q.projectId);
  for (const t of flagged) cards.set(t.id, t.projectId);
  // AI-535: an epic whose breakdown waits is one row, the breakdown's, questions and all.
  for (const d of parts.decisions ?? []) if (d.epicId) cards.delete(d.epicId);
  const byProject = new Map<string, number>();
  const add = (projectId: string) => byProject.set(projectId, (byProject.get(projectId) ?? 0) + 1);
  // AI-683: the same rows per kind of ask, as the inbox's group headings count them.
  const byGroup = emptyGroups();
  const byProjectGroup = new Map<string, Record<NeedsYouGroup, number>>();
  const addTo = (projectId: string | null, group: NeedsYouGroup) => {
    byGroup[group]++;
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
  const { allRows, projectRows } = cardRows(cards, tickets, questions);
  const stale = tally(
    allRows.values(),
    () => byGroup,
    () => byRoutine,
  );
  for (const row of projectRows.values()) add(row.projectId);
  tally(
    projectRows.values(),
    (p) => entry(byProjectGroup, p, emptyGroups),
    (p) => entry(byProjectRoutine, p, emptyRoutine),
  );
  const decisions = parts.decisions ?? [];
  const alerts = parts.alerts ?? [];
  const merges = parts.merges ?? [];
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
    total: allRows.size + rest.length,
    tickets: allRows.size,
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

/** One ticket row of the inbox as the counts see it: a card, or a rollout's cards folded. */
type CardRow = {
  projectId: string;
  stale: boolean;
  group: NeedsYouGroup | null;
  cluster: RoutineCluster | null;
  members: number;
};

/** Counts rows by group and routine cluster in the maps given; returns how many are stale. */
function tally(
  rows: Iterable<CardRow>,
  groupsOf: (projectId: string) => Record<NeedsYouGroup, number>,
  routineOf: (projectId: string) => Record<RoutineCluster, number>,
): number {
  let stale = 0;
  for (const row of rows) {
    if (row.stale) stale++;
    else if (row.group) groupsOf(row.projectId)[row.group]++;
    const cluster = rowCluster(row);
    if (cluster) routineOf(row.projectId)[cluster]++;
  }
  return stale;
}

/** The map's value at `key`, set to `empty()` first when missing. */
function entry<T>(map: Map<string, T>, key: string, empty: () => T): T {
  const value = map.get(key) ?? empty();
  map.set(key, value);
  return value;
}

/**
 * The inbox's ticket rows (AI-1058): a platform rollout's cards are one row, in all projects
 * (`allRows`) and in each project (`projectRows`); every other card is its own row.
 */
function cardRows(
  cards: ReadonlyMap<string, string>,
  tickets: ReadonlyMap<string, Ticket>,
  questions: readonly Question[],
) {
  const openOn = new Map<string, number>();
  for (const q of questions) openOn.set(q.ticketId, (openOn.get(q.ticketId) ?? 0) + 1);
  const allRows = new Map<string, CardRow>();
  const projectRows = new Map<string, CardRow>();
  for (const [ticketId, projectId] of cards) {
    const ticket = tickets.get(ticketId);
    const open = openOn.get(ticketId) ?? 0;
    const rollout = rolloutOf(ticket);
    const id = rollout ? rolloutId(rollout) : `ticket:${ticketId}`;
    // Stale cards are listed last under their own heading, not in a group (AI-683).
    const card: CardRow = isStale(ticket)
      ? { projectId, stale: true, group: null, cluster: "stale", members: 1 }
      : {
          projectId,
          stale: false,
          group: needsYouGroupOf(ticket, open),
          cluster: routineClusterOf(ticket, open),
          members: 1,
        };
    keepRow(allRows, id, card);
    keepRow(projectRows, `${projectId}|${id}`, card);
  }
  return { allRows, projectRows };
}

/**
 * Adds a card to its row (AI-1058): the row takes the group and cluster of its most pressing
 * card, as `foldRollouts` shows it first, and is stale only when every card on it is.
 */
function keepRow(rows: Map<string, CardRow>, id: string, card: CardRow): void {
  const prev = rows.get(id);
  if (!prev) {
    rows.set(id, card);
    return;
  }
  const better =
    (prev.stale && !card.stale) ||
    (!prev.stale &&
      !card.stale &&
      card.group !== null &&
      prev.group !== null &&
      groupRank(card.group) < groupRank(prev.group));
  rows.set(id, { ...(better ? card : prev), members: prev.members + 1 });
}

/**
 * A row's routine cluster: a rollout row over several tickets needs judgement (null), since one
 * routine action would settle only one of them (`decisionRow` in the web inbox agrees).
 */
const rowCluster = (row: CardRow): RoutineCluster | null =>
  row.stale ? "stale" : row.members > 1 ? null : row.cluster;

/** An inbox card's routine cluster, as `waitingCounts` counts its row (`rowCluster`). */
export const cardCluster = (card: InboxCard, stale: boolean): RoutineCluster | null =>
  stale
    ? "stale"
    : (card.rollout?.projects.length ?? 1) > 1
      ? null
      : routineClusterOf(card.ticket, card.questions.length);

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
   * AI-1058: the card is its platform rollout's one row (`rolloutOf`); `projects` names each
   * project's ticket on it and its cause, this card's own first. Absent for any other card.
   */
  rollout?: RolloutRef & { projects: RolloutMember[] };
};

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
 * The inbox as ticket cards in priority order, split into active and stale (listed last). A
 * platform rollout's cards are one row (AI-1058) unless `fold` is false: per-ticket readers (a
 * milestone's tickets, each halting ticket's notice, the API's question order) need every card.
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
  const ordered = [
    ...sorted.filter((c) => !isStale(c.ticket)),
    ...sorted.filter((c) => isStale(c.ticket)),
  ];
  const rows = opts.fold === false ? ordered : foldRollouts(ordered);
  return {
    active: rows.filter((c) => !isStale(c.ticket)),
    stale: rows.filter((c) => isStale(c.ticket)),
  };
}

/**
 * AI-1058: each platform rollout's cards as one row, the first in inbox order (its most pressing
 * ask) with every project's ticket and cause on it. Active cards come before stale ones, so a
 * rollout's row is stale only when every ticket on it is.
 */
function foldRollouts(cards: readonly InboxCard[]): InboxCard[] {
  const rows = new Map<string, InboxCard>();
  const out: InboxCard[] = [];
  for (const card of cards) {
    const ref = rolloutOf(card.ticket);
    if (!ref) {
      out.push(card);
      continue;
    }
    const member: RolloutMember = {
      projectId: card.projectId,
      ticketId: card.ticketId,
      ticketKey: card.ticket?.key ?? null,
      cause: rolloutCause(card.ticket, card.questions),
    };
    const row = rows.get(rolloutId(ref));
    if (row?.rollout) {
      row.rollout.projects.push(member);
      continue;
    }
    const first = { ...card, rollout: { ...ref, projects: [member] } };
    rows.set(rolloutId(ref), first);
    out.push(first);
  }
  return out;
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
