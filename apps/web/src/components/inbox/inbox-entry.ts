import type {
  CriticalBlocker,
  DependencyAlert,
  DependencyAlertGroup,
  DependencyAlertProblem,
  SystemReviewAlert,
  WaitingEpicBreakdown,
  WaitingMerge,
} from "@andy/contracts";
import { blockerRoutine, routineClusterOf, type DecisionRow } from "@andy/domain";
import { blockerLabel } from "@/components/inbox/CriticalBlockers";
import { groupLabel } from "@/components/inbox/DependencyAlerts";
import { reviewAlertLabel } from "@/components/inbox/ReviewAlerts";
import type { InboxCard, NeedsYouGroup } from "@/lib/needs-you";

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
  | { kind: "ticket"; id: string; group: Group; card: InboxCard; projectName: string };

/** A row's heading: its kind of ask (AI-683), or Stale, listed last. */
export type Group = NeedsYouGroup | "stale";

/** A row's key or short label: "AI-42", "Red main". */
export function entryKey(entry: Entry): string {
  if (entry.kind === "blocker") return blockerLabel(entry.blocker);
  if (entry.kind === "merge") return entry.merge.ticketKey;
  if (entry.kind === "alert") return groupLabel(entry.alerts);
  if (entry.kind === "alert-problem") return "Not checked";
  if (entry.kind === "review") return reviewAlertLabel(entry.review);
  if (entry.kind === "breakdown") return entry.waiting.epicKey;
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
  return entry.card.ticket?.title ?? "Ticket";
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
        cluster:
          entry.group === "stale" ? "stale" : routineClusterOf(card.ticket, card.questions.length),
        since: flaggedAt(card),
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
