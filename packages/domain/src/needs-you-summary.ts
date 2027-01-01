import type { NeedsYouCause, Ticket } from "@andy/contracts";
import { isHaltingTicket } from "./critical-blockers";
import { NEEDS_YOU_GROUPS, type NeedsYouGroup } from "./needs-you-group";
import { needsYouAdvice } from "./needs-you-reason";

/**
 * The Needs-you summary (AI-923): what waits on Andy split into rows that need his judgement and
 * routine clusters, rows of one cause he settles the same way each time (refine, retry, close).
 * Counted from the same rows as the Needs-you number, so the two parts always add up to it. No
 * model call. The inbox page, the daily digest email and MCP `list_needs_me` lead with ranked
 * decisions instead (AI-1051, AI-1052, `needs-you-decisions.ts`); their routine clusters the list
 * doesn't show row by row are counted from here.
 */

/** A cluster of routine rows: one cause (or a few settled alike), one main action. */
export type RoutineCluster =
  | "not_ready"
  | "could_not_start"
  | "unowned_prs"
  | "conflicts"
  | "merge_failed"
  | "to_done"
  | "leftovers"
  | "config_proposals"
  | "epics_to_break_down"
  /** AI-917: GitHub's API limit for the App: shown while it lasts, clears itself. */
  | "github_limit"
  | "stale";

/**
 * The clusters in the order the summary lists them, each with its noun (singular, plural), and
 * the inbox group its rows are listed under (the summary line links there; `stale`: Stale).
 */
export const ROUTINE_CLUSTERS: readonly {
  id: RoutineCluster;
  one: string;
  many: string;
  group: NeedsYouGroup | "stale";
}[] = [
  {
    id: "not_ready",
    one: "ticket not ready to build",
    many: "tickets not ready to build",
    group: "decide",
  },
  {
    id: "could_not_start",
    one: "task that couldn't start",
    many: "tasks that couldn't start",
    group: "failed",
  },
  { id: "unowned_prs", one: "PR no ticket owns", many: "PRs no ticket owns", group: "act" },
  {
    id: "conflicts",
    one: "PR that conflicts with main",
    many: "PRs that conflict with main",
    group: "act",
  },
  {
    id: "merge_failed",
    one: "PR that couldn't merge",
    many: "PRs that couldn't merge",
    group: "act",
  },
  { id: "to_done", one: "ticket to move to Done", many: "tickets to move to Done", group: "act" },
  {
    id: "leftovers",
    one: "flag left from a removed feature",
    many: "flags left from removed features",
    group: "act",
  },
  { id: "config_proposals", one: "config proposal", many: "config proposals", group: "decide" },
  {
    id: "epics_to_break_down",
    one: "epic to break down",
    many: "epics to break down",
    group: "decide",
  },
  {
    id: "github_limit",
    one: "GitHub limit that clears itself",
    many: "GitHub limits that clear themselves",
    group: "critical",
  },
  {
    id: "stale",
    one: "finished ticket with questions left",
    many: "finished tickets with questions left",
    group: "stale",
  },
];

/**
 * Which flag causes are routine, and their cluster; null: the row needs Andy's judgement. A new
 * cause can't compile without a choice here; a routine cause's `CAUSE_RULES` group is its
 * cluster's (tested), so the summary can take routine rows out of their group's count. Judgement: anything that stops all work, merges only
 * he makes, failed work to dig into, a step written for him, security.
 */
export const ROUTINE_CAUSES: Record<NeedsYouCause, RoutineCluster | null> = {
  blocker_cycle: null,
  bot_pr_fix: null,
  build_cap: null,
  deploy_failed: null,
  deploy_fix: null,
  epic_sync: null,
  eval_regressed: null,
  fix_cap: null,
  main_red_fix: null,
  merge_failed: "merge_failed",
  merge_hold: null,
  night_report: "leftovers",
  night_skipped: "leftovers",
  not_ready: "not_ready",
  plan_rejected: "leftovers",
  plan_review: "leftovers",
  platform_fix: null,
  platform_restart: null,
  pr_closed: null,
  pr_unowned: "unowned_prs",
  preview_check_cap: null,
  questions: null,
  refine_cap: "not_ready",
  required_check_missing: null,
  review_no_pr: "to_done",
  stalled: null,
  start_failed: "could_not_start",
  sync_cap: null,
  sync_stopped: "conflicts",
  todo: null,
  tolerance_lowered: "leftovers",
  verify_cap: "to_done",
  verify_failed: null,
  verifying_moved_by_hand: "to_done",
  verifying_stuck: "to_done",
};

/**
 * A flagged ticket's routine cluster, or null when it needs Andy's judgement: open questions, a
 * halting flag (AI-901), a failed task, or a cause `ROUTINE_CAUSES` leaves to him.
 */
export function routineClusterOf(
  ticket:
    | (Pick<Ticket, "needsAttention" | "needsYouReason"> &
        Partial<Pick<Ticket, "stage" | "type" | "title" | "archived">>)
    | undefined,
  openQuestions: number,
): RoutineCluster | null {
  if (!ticket || openQuestions > 0 || isHaltingTicket(ticket)) return null;
  const advice = needsYouAdvice(ticket);
  if (advice?.kind !== "system" || !advice.cause) return null;
  return ROUTINE_CAUSES[advice.cause];
}

/** One summary line: a group of rows needing judgement, or a routine cluster. */
export interface NeedsYouSummaryLine {
  kind: "judgement" | "routine";
  /** The group's or the cluster's id. */
  id: NeedsYouGroup | RoutineCluster;
  /** The inbox group its rows are listed under, where the line links. */
  group: NeedsYouGroup | "stale";
  count: number;
  /** Plain words with the count: "3 ready to merge", "12 tickets not ready to build". */
  text: string;
}

export interface NeedsYouSummary {
  /** Rows that need Andy's judgement; `judgement + routine` is the Needs-you number. */
  judgement: number;
  routine: number;
  /** Judgement lines first, by inbox group order, then routine clusters; none with 0 rows. */
  lines: NeedsYouSummaryLine[];
  /** One sentence for the email and MCP: "6 need your judgement; 41 are routine." */
  headline: string;
}

/** The Needs-you counts the summary reads (`waitingCounts`'s, in one scope). */
export interface SummaryCounts {
  total: number;
  byGroup: Record<NeedsYouGroup, number>;
  byRoutine: Record<RoutineCluster, number>;
}

const JUDGEMENT_WORDS: Record<NeedsYouGroup, { one: string; many: string }> = {
  critical: { one: "item blocking all work", many: "items blocking all work" },
  merge: { one: "PR ready to merge", many: "PRs ready to merge" },
  decide: { one: "answer or approval", many: "answers or approvals" },
  act: { one: "check or step for you", many: "checks or steps for you" },
  security: { one: "security item", many: "security items" },
  failed: { one: "failed task to look into", many: "failed tasks to look into" },
  platform: { one: "platform problem", many: "platform problems" },
};

const words = (n: number, w: { one: string; many: string }) => `${n} ${n === 1 ? w.one : w.many}`;

export const emptyRoutine = (): Record<RoutineCluster, number> => ({
  not_ready: 0,
  could_not_start: 0,
  unowned_prs: 0,
  conflicts: 0,
  merge_failed: 0,
  to_done: 0,
  leftovers: 0,
  config_proposals: 0,
  epics_to_break_down: 0,
  github_limit: 0,
  stale: 0,
});

/**
 * The summary for these counts. A group's judgement count is its rows less the routine ones
 * listed under it; stale rows are counted in no group, so their cluster is all routine.
 */
export function needsYouSummary(counts: SummaryCounts): NeedsYouSummary {
  const routineIn = new Map<NeedsYouGroup | "stale", number>();
  for (const c of ROUTINE_CLUSTERS)
    routineIn.set(c.group, (routineIn.get(c.group) ?? 0) + counts.byRoutine[c.id]);
  const lines: NeedsYouSummaryLine[] = [];
  for (const g of NEEDS_YOU_GROUPS) {
    // AI-872: To merge rows are outside the Needs-you number, so the summary leaves them out.
    if (g.id === "merge") continue;
    const n = Math.max(0, counts.byGroup[g.id] - (routineIn.get(g.id) ?? 0));
    if (n > 0)
      lines.push({
        kind: "judgement",
        id: g.id,
        group: g.id,
        count: n,
        text: words(n, JUDGEMENT_WORDS[g.id]),
      });
  }
  for (const c of ROUTINE_CLUSTERS) {
    const n = counts.byRoutine[c.id];
    if (n > 0)
      lines.push({ kind: "routine", id: c.id, group: c.group, count: n, text: words(n, c) });
  }
  const routine = ROUTINE_CLUSTERS.reduce((sum, c) => sum + counts.byRoutine[c.id], 0);
  const judgement = Math.max(0, counts.total - routine);
  return { judgement, routine, lines, headline: headlineOf(judgement, routine) };
}

function headlineOf(judgement: number, routine: number): string {
  if (judgement + routine === 0) return "Nothing needs you.";
  const need = `${judgement} ${judgement === 1 ? "needs" : "need"} your judgement`;
  const rest = `${routine} ${routine === 1 ? "is" : "are"} routine`;
  return `${need}; ${rest}.`;
}

/** A blocker row's routine cluster (AI-917): GitHub's limit needs nothing from Andy. */
export const blockerRoutine = (cause: string | undefined): RoutineCluster | null =>
  cause === "github_limited" ? "github_limit" : null;
