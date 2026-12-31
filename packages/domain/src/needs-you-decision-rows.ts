import type {
  CriticalBlocker,
  DependencyAlertGroup,
  DependencyAlertProblem,
  SectionProposalRow,
  SystemReviewAlert,
  WaitingEpicBreakdown,
  WaitingMerge,
  WaitingPlanChange,
} from "@andy/contracts";
import { isHaltingMerge } from "./critical-blockers";
import {
  cardCluster,
  inboxCards,
  summaryIn,
  type InboxCard,
  type NeedsYou,
  type waitingCounts,
} from "./inbox-order";
import { needsYouDecisions, type DecisionRow, type NeedsYouDecisions } from "./needs-you-decisions";
import type { WaitingBehind } from "./needs-you-decisions-behind";
import { NEEDS_YOU_GROUPS, type NeedsYouGroup } from "./needs-you-group";
import { blockerRoutine, type RoutineCluster } from "./needs-you-summary";
import { recommendedOn } from "./needs-you-batch-questions";
import { sectionProposalHref, sectionProposalTitle } from "./section-proposals";

/**
 * The inbox's decisions read on the server (AI-1052): the daily digest email and MCP
 * `list_needs_me` lead with the same ranked decisions as the inbox page (AI-1051). The rows are
 * built in the inbox list's order with the same ids, groups, clusters and flag times as the
 * page's (`apps/web/.../inbox-entry.ts`), so `needsYouDecisions` ranks them the same way. Labels
 * and titles are plain text for the email and MCP; they don't change the order.
 */

/** What the inbox lists, as the server reads it (`readWaiting`). */
export interface DecisionSources {
  inbox: NeedsYou;
  blockers: readonly CriticalBlocker[];
  merges: readonly WaitingMerge[];
  breakdowns: readonly Pick<
    WaitingEpicBreakdown,
    "projectId" | "epicId" | "epicKey" | "epicTitle"
  >[];
  alertGroups: readonly DependencyAlertGroup[];
  alertProblems: readonly DependencyAlertProblem[];
  reviews: readonly SystemReviewAlert[];
  /** AI-1331: plan changes waiting (one per project), as the inbox lists them. */
  planChanges?: readonly Pick<WaitingPlanChange, "projectId" | "projectKey" | "status">[];
  /** AI-1331: weekly-review doc fixes waiting (one row per project). */
  sectionProposals?: readonly SectionProposalRow[];
  /** Tickets waiting behind each flagged ticket (`needsYou().waitingBehind`). */
  waitingBehind?: WaitingBehind;
  /** The Needs-you counts: routine clusters the list doesn't show row by row come from them. */
  counts?: ReturnType<typeof waitingCounts>;
  /** One project's inbox (`/p/<project>/inbox`): its cards only; blockers come already filtered. */
  projectId?: string | undefined;
  /** Words for a row, by row id: the inbox page keeps its own labels and titles (`entryKey`). */
  labels?: ReadonlyMap<string, { label: string; title: string }>;
}

type Group = NeedsYouGroup | "stale";
type Row = Omit<DecisionRow, "halting">;

/** When a card was flagged: its reason's time, else its oldest open question's. */
function flaggedAt(card: InboxCard | undefined): string | null {
  if (!card) return null;
  // AI-1511: a hand checks row is as old as its oldest step.
  if (card.handChecks)
    return card.handChecks.tickets.flatMap((t) => t.needsYouReason?.at ?? []).sort()[0] ?? null;
  const asked = card.questions.map((q) => q.createdAt).sort()[0];
  return card.ticket?.needsYouReason?.at ?? asked ?? null;
}

const BLOCKER_LABEL: Record<string, string> = {
  quota_paused: "Quota",
  github_limited: "GitHub limit",
  project_stalled: "Stalled",
};

/**
 * AI-1331: rows decided on their own page, not in the inbox's detail: one per project with a
 * plan change waiting, and one per project with weekly-review doc fixes waiting.
 */
function ownPageRows(s: DecisionSources): Row[] {
  const inScope = (projectId: string) => !s.projectId || projectId === s.projectId;
  const base = { group: "decide" as const, ticketId: null, cluster: null, since: null };
  return [
    ...(s.planChanges ?? [])
      .filter((w) => inScope(w.projectId))
      .map((w) => ({
        ...base,
        id: `plan-change:${w.projectId}`,
        label: w.projectKey,
        title:
          w.status === "failed"
            ? "Plan change: drafting stopped"
            : "Plan change: answer and approve",
        projectId: w.projectId,
        href: `/p/${w.projectId}/plan`,
      })),
    ...(s.sectionProposals ?? [])
      .filter((p) => inScope(p.projectId))
      .map((p) => ({
        ...base,
        id: `doc-edits:${p.projectId}`,
        label: p.projectKey,
        title: sectionProposalTitle(p),
        projectId: p.projectId,
        href: sectionProposalHref(p),
      })),
  ];
}

/**
 * The inbox list's rows as decisions read them, in its order: by group (blockers, merges,
 * breakdowns, plan changes, doc fixes, alerts, reviews, then ticket cards, each kept in its own
 * order), stale cards last. To merge rows are outside the Needs-you number (AI-872): only a
 * halting merge is a row here. Every other kind the Needs-you total counts has a row, or a routine
 * cluster's count (`countedClusters`), so no counted ask is missing here (AI-1331).
 */
export function inboxDecisionRows(s: DecisionSources): DecisionRow[] {
  const cards = inboxCards(s.inbox, s.projectId);
  const epics = new Set(s.breakdowns.map((w) => w.epicId));
  const cardOf = (epicId: string) =>
    [...cards.active, ...cards.stale].find((c) => c.ticketId === epicId);
  const row = (r: Partial<Row> & Pick<Row, "id" | "group" | "label" | "title">): Row => ({
    projectId: null,
    ticketId: null,
    cluster: null,
    since: null,
    ...r,
  });
  const ticket = (c: InboxCard, group: Group): Row =>
    row({
      id: c.ticketId,
      group,
      // AI-1511: a hand checks row is its project's ("AI: 5 things to try"), not its first ticket's.
      label: (c.handChecks ? c.ticket?.key.replace(/-\d+$/, "") : c.ticket?.key) ?? "",
      title: c.handChecks?.title ?? c.ticket?.title ?? "Ticket",
      projectId: c.projectId,
      ticketId: c.ticketId,
      cluster: group === "stale" ? "stale" : cardCluster(c),
      since: flaggedAt(c),
      // AI-1053: its questions Take recommended answers; a stale card's are never listed.
      ...(group === "stale" ? {} : recommendedOn(c.ticket, c.questions)),
    });
  const rows: Row[] = [
    ...s.blockers.map((b) =>
      row({
        id: b.id,
        group: "critical",
        label: BLOCKER_LABEL[b.cause] ?? "Red main",
        title: b.title,
        projectId: b.projectId,
        cluster: blockerRoutine(b.cause),
        since: b.since,
      }),
    ),
    ...s.merges
      .filter((m) => isHaltingMerge(m))
      .map((m) =>
        row({
          id: m.prUrl,
          group: "critical",
          label: m.ticketKey,
          title: m.ticketTitle,
          projectId: m.projectId,
        }),
      ),
    ...s.breakdowns.map((w) =>
      row({
        id: w.epicId,
        group: "decide",
        label: w.epicKey,
        title: `Breakdown waiting: ${w.epicTitle}`,
        projectId: w.projectId,
        ticketId: w.epicId,
        since: flaggedAt(cardOf(w.epicId)),
      }),
    ),
    ...ownPageRows(s),
    ...s.alertGroups.map((g) =>
      row({
        id: `alerts:${g.id}`,
        group: "security",
        label: `${g.repo}: ${g.packageName}`,
        title: g.headline,
        projectId: g.projectId,
      }),
    ),
    ...s.alertProblems.map((p) =>
      row({
        id: `alert-problem:${p.source === "image-scan" ? "image:" : ""}${p.projectId}:${p.repo}`,
        group: "security",
        label: "Not checked",
        title: p.headline,
        projectId: p.projectId,
      }),
    ),
    ...s.reviews.map((r) =>
      row({
        id: r.id,
        group: "security",
        label: r.projectKey,
        title: r.headline,
        projectId: r.projectId,
        since: r.since,
      }),
    ),
    ...cards.active.filter((c) => !epics.has(c.ticketId)).map((c) => ticket(c, c.group)),
  ];
  // A stable sort by group keeps each group's own order, as the inbox list does.
  const rank = new Map<Group, number>(NEEDS_YOU_GROUPS.map((g, i) => [g.id, i]));
  rows.sort((x, y) => (rank.get(x.group) ?? 0) - (rank.get(y.group) ?? 0));
  const stale = cards.stale.filter((c) => !epics.has(c.ticketId)).map((c) => ticket(c, "stale"));
  return [...rows, ...stale].map((r) => ({
    ...r,
    ...s.labels?.get(r.id),
    halting: r.group === "critical",
  }));
}

/** Routine clusters the list counts but doesn't show row by row, from the Needs-you counts. */
export function countedClusters(
  counts: ReturnType<typeof waitingCounts>,
  projectId?: string,
): Partial<Record<RoutineCluster, number>> {
  const counted: Partial<Record<RoutineCluster, number>> = {};
  for (const l of summaryIn(counts, projectId).lines)
    if (l.kind === "routine") counted[l.id as RoutineCluster] = l.count;
  return counted;
}

/** The inbox's ranked decisions, as the inbox page shows them under `/all/inbox`. */
export function inboxDecisions(s: DecisionSources): NeedsYouDecisions {
  return needsYouDecisions(
    inboxDecisionRows(s),
    s.waitingBehind ?? {},
    s.counts ? countedClusters(s.counts, s.projectId) : {},
  );
}
