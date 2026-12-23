import type {
  CriticalBlocker,
  DependencyAlert,
  DependencyAlertGroup,
  DependencyAlertProblem,
  Project,
  SystemReviewAlert,
  WaitingEpicBreakdown,
  WaitingMerge,
} from "@andy/contracts";
import {
  blockerRoutine,
  cardCluster,
  isHaltingMerge,
  recommendedOn,
  type DecisionRow,
} from "@andy/domain";
import { blockerLabel } from "@/components/inbox/CriticalBlockers";
import { groupLabel } from "@/components/inbox/DependencyAlerts";
import { reviewAlertLabel } from "@/components/inbox/ReviewAlerts";
import { NEEDS_YOU_GROUPS, type InboxCard, type NeedsYouGroup } from "@/lib/needs-you";

/*
 * The inbox list's rows (`InboxPage`), their key and title, and each as the decisions above the
 * list read it (AI-1051). Its own module so the page stays one screen of layout.
 */

/**
 * One row of the inbox list: a PR waiting for Andy's merge, an epic's breakdown waiting with the
 * epic's own questions (AI-535: one row per epic), a repo's dependency alerts on one package
 * (AI-498, AI-514) or a repo whose alerts couldn't be checked, a review type gone stale, failed
 * or with long-open findings (AI-591), a blocker that stops all work with no row of its own
 * (AI-901), or a ticket waiting on him.
 */
export type Entry =
  | { kind: "blocker"; id: string; group: Group; blocker: CriticalBlocker }
  | { kind: "merge"; id: string; group: Group; merge: WaitingMerge }
  | {
      kind: "breakdown";
      id: string;
      group: Group;
      waiting: WaitingEpicBreakdown;
      card: InboxCard | undefined;
      projectName: string;
    }
  | {
      kind: "alert";
      id: string;
      group: Group;
      alerts: DependencyAlertGroup;
      list: DependencyAlert[];
    }
  | { kind: "alert-problem"; id: string; group: Group; problem: DependencyAlertProblem }
  | { kind: "review"; id: string; group: Group; review: SystemReviewAlert }
  | {
      kind: "ticket";
      id: string;
      group: Group;
      card: InboxCard;
      projectName: string;
      /** AI-1058: a rollout row's project names, by project id. */
      projectNames?: Record<string, string>;
    };

/** A row's heading: its kind of ask (AI-683), or Stale, listed last. */
export type Group = NeedsYouGroup | "stale";

/**
 * The list's rows in order (AI-683): by kind of ask (`NEEDS_YOU_GROUPS`: merges, answers and
 * decisions, checks and moves, security and reviews, failed work, platform problems), then Stale.
 * Ticket cards come in the domain's order (`inboxCards`), already grouped. An epic whose breakdown
 * waits is its breakdown's row only, with its own card folded in (AI-535). The server builds the
 * same rows for the email and MCP (`inboxDecisionRows`); `inbox-entry.test.ts` keeps them equal.
 */
export function inboxEntries({
  blockers,
  merges,
  breakdowns,
  security,
  reviews,
  cards,
  projects,
}: {
  blockers: CriticalBlocker[];
  merges: WaitingMerge[];
  breakdowns: WaitingEpicBreakdown[];
  security: {
    alerts: DependencyAlert[];
    groups: DependencyAlertGroup[];
    problems: DependencyAlertProblem[];
  };
  reviews: SystemReviewAlert[];
  cards: { active: InboxCard[]; stale: InboxCard[] };
  projects: Project[];
}): Entry[] {
  const epics = new Set(breakdowns.map((w) => w.epicId));
  const active = cards.active.filter((c) => !epics.has(c.ticketId));
  const stale = cards.stale.filter((c) => !epics.has(c.ticketId));
  const cardOf = (epicId: string) =>
    [...cards.active, ...cards.stale].find((c) => c.ticketId === epicId);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const ticket = (card: InboxCard, group: Group): Entry => ({
    kind: "ticket",
    id: card.ticketId,
    group,
    card,
    projectName: projectName(card.projectId),
    ...(card.rollout
      ? {
          projectNames: Object.fromEntries(
            card.rollout.projects.map((p) => [p.projectId, projectName(p.projectId)]),
          ),
        }
      : {}),
  });
  const rows: Entry[] = [
    ...blockers.map((b): Entry => ({ kind: "blocker", id: b.id, group: "critical", blocker: b })),
    // AI-901: a fix for a red default branch or a failed deploy stops all work until it lands.
    ...merges.map((m): Entry => ({
      kind: "merge",
      id: m.prUrl,
      group: isHaltingMerge(m) ? "critical" : "merge",
      merge: m,
    })),
    ...breakdowns.map((w): Entry => ({
      kind: "breakdown",
      // The epic's id, as its ticket row had: a link or selection to the epic lands here.
      id: w.epicId,
      group: "decide",
      waiting: w,
      card: cardOf(w.epicId),
      projectName: projectName(w.projectId),
    })),
    ...security.groups.map((g): Entry => ({
      kind: "alert",
      id: `alerts:${g.id}`,
      group: "security",
      alerts: g,
      list: g.numbers.flatMap(
        (n) =>
          security.alerts.find(
            (a) =>
              a.projectId === g.projectId &&
              a.repo === g.repo &&
              (a.source ?? "dependabot") === g.source &&
              a.number === n,
          ) ?? [],
      ),
    })),
    ...security.problems.map((p): Entry => ({
      kind: "alert-problem",
      id: `alert-problem:${p.source === "image-scan" ? "image:" : ""}${p.projectId}:${p.repo}`,
      group: "security",
      problem: p,
    })),
    ...reviews.map((r): Entry => ({ kind: "review", id: r.id, group: "security", review: r })),
    ...active.map((c) => ticket(c, c.group)),
  ];
  // A stable sort by group keeps each group's own order (merges in board order, cards by
  // `inboxCards`).
  const rank = new Map<Group, number>(NEEDS_YOU_GROUPS.map((g, i) => [g.id, i]));
  rows.sort((x, y) => (rank.get(x.group) ?? 0) - (rank.get(y.group) ?? 0));
  return [...rows, ...stale.map((c) => ticket(c, "stale"))];
}

/** A row's key or short label: "AI-42", "Red main". */
export function entryKey(entry: Entry): string {
  if (entry.kind === "blocker") return blockerLabel(entry.blocker);
  if (entry.kind === "merge") return entry.merge.ticketKey;
  if (entry.kind === "alert") return groupLabel(entry.alerts);
  if (entry.kind === "alert-problem") return "Not checked";
  if (entry.kind === "review") return reviewAlertLabel(entry.review);
  if (entry.kind === "breakdown") return entry.waiting.epicKey;
  // AI-1058: a rollout row is one row for all its projects.
  if (entry.card.rollout) return `${entry.card.rollout.projects.length} projects`;
  return entry.card.ticket?.key ?? "";
}

/** A row's title. */
export function entryTitle(entry: Entry): string {
  if (entry.kind === "blocker") return entry.blocker.title;
  if (entry.kind === "merge") return entry.merge.ticketTitle;
  if (entry.kind === "alert") {
    const g = entry.alerts;
    return g.count === 1 ? `${g.packageName}: ${entry.list[0]?.summary ?? ""}` : g.packageName;
  }
  if (entry.kind === "alert-problem") return entry.problem.headline;
  if (entry.kind === "review") return entry.review.headline;
  if (entry.kind === "breakdown") return entry.waiting.epicTitle;
  return entry.card.rollout?.title ?? entry.card.ticket?.title ?? "Ticket";
}

/**
 * A row as the decisions read it (AI-1051): its routine cluster (none: it needs judgement),
 * whether it stops all work, and when it was flagged. To merge rows are outside the Needs-you
 * number (AI-872), so only a halting merge is a decision.
 */
export function decisionRow(entry: Entry): DecisionRow | null {
  const base = {
    id: entry.id,
    label: entryKey(entry),
    title: entryTitle(entry),
    group: entry.group,
    halting: entry.group === "critical",
    ticketId: null,
    cluster: null,
    since: null,
  };
  switch (entry.kind) {
    case "blocker":
      return {
        ...base,
        projectId: entry.blocker.projectId,
        cluster: blockerRoutine(entry.blocker.cause),
        since: entry.blocker.since,
      };
    case "merge":
      return entry.group === "critical" ? { ...base, projectId: entry.merge.projectId } : null;
    case "breakdown":
      return {
        ...base,
        projectId: entry.waiting.projectId,
        ticketId: entry.waiting.epicId,
        since: flaggedAt(entry.card),
      };
    case "alert":
      return { ...base, projectId: entry.alerts.projectId };
    case "alert-problem":
      return { ...base, projectId: entry.problem.projectId };
    case "review":
      return { ...base, projectId: entry.review.projectId, since: entry.review.since };
    case "ticket": {
      const { card } = entry;
      return {
        ...base,
        projectId: card.projectId,
        ticketId: card.ticketId,
        cluster: entry.group === "stale" ? "stale" : cardCluster(card),
        since: flaggedAt(card),
        // AI-1053: its questions Apply recommended answers; a stale card's are never listed.
        ...(entry.group === "stale" ? {} : recommendedOn(card.ticket, card.questions)),
      };
    }
  }
}

/** When a card was flagged: its reason's time, else its oldest open question's. */
function flaggedAt(card: InboxCard | undefined): string | null {
  if (!card) return null;
  const asked = card.questions.map((q) => q.createdAt).sort()[0];
  return card.ticket?.needsYouReason?.at ?? asked ?? null;
}
