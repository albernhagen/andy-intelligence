import type { DoAllCluster } from "@andy/contracts";
import { hasDoAll } from "./needs-you-batch";
import type { NeedsYouGroup } from "./needs-you-group";
import { ROUTINE_CLUSTERS, type RoutineCluster } from "./needs-you-summary";
import type { WaitingBehind } from "./needs-you-decisions-behind";

/**
 * The Needs-you decisions (AI-1051): the top of the inbox lists what Andy decides, not counts. A
 * decision is the inbox rows, across projects, that share a cause and one recommended action: a
 * routine cluster (`ROUTINE_CLUSTERS`) is one decision, and a row that needs his judgement is a
 * decision of its own. Ranked by the tickets waiting behind it (their `blockedBy` names one of its
 * rows), then the oldest flag first. A read model over the rows the inbox lists: no store, no
 * model call. It replaces the summary's count lines on the inbox page; the daily digest and MCP
 * `list_needs_me` lead with the same decisions (AI-1052, `needs-you-decision-rows.ts`). AI-1053:
 * open questions with a recommended option are one more decision, "N questions with a recommended
 * answer", with Take recommended; a row whose every open question is one of them is listed there
 * instead of as its own decision.
 */

/** Decisions shown before the "N more" line; one that stops all work shows past it. */
export const DECISIONS_SHOWN = 10;

/** One inbox row as a decision reads it. */
export interface DecisionRow {
  /** The inbox row's id: Open's list picks it. */
  id: string;
  projectId: string | null;
  /** The ticket behind the row, when it has one: what `WaitingBehind` is keyed by. */
  ticketId: string | null;
  /** The row's key or short label ("AI-42"). */
  label: string;
  title: string;
  /** Its routine cluster; null: it needs Andy's judgement (`routineClusterOf`). */
  cluster: RoutineCluster | null;
  /** It stops all work (`isHaltingTicket`, a blocker, a halting merge): always shown. */
  halting: boolean;
  /** When it was flagged; null when unknown (sorted after every known time). */
  since: string | null;
  /** The inbox group it is listed under. */
  group: NeedsYouGroup | "stale";
  /** AI-1053: its open questions Take recommended answers (`recommendedOn`); absent: none. */
  recommended?: number;
  /** AI-1053: that is every open question it has, so the questions decision settles it. */
  allRecommended?: boolean;
  /**
   * AI-1331: the app path where Andy decides it, for a row the inbox list doesn't pick (a doc
   * edit, a plan change): Open, the digest and MCP go there.
   */
  href?: string;
}

export interface NeedsYouDecision {
  /** The cluster's id, `questions` (AI-1053), or `row:<row id>` for a judgement row. */
  id: string;
  kind: "routine" | "judgement";
  cluster: RoutineCluster | null;
  /** The Do all group Take recommended runs; null: none. */
  doAll: DoAllCluster | null;
  /** Routine: "12 tickets not ready to build"; judgement: the row's title. */
  text: string;
  /** Judgement: the row's key or label; routine: null. */
  label: string | null;
  /** The inbox group its rows are listed under. */
  group: NeedsYouGroup | "stale";
  /** Its rows in the list; empty for a cluster the list doesn't show row by row. */
  rows: DecisionRow[];
  /** AI-1331: a judgement row's `href`: where Andy decides it. */
  href?: string;
  /** How many rows it settles. */
  count: number;
  /** Projects its rows are in. */
  projects: number;
  /** Open tickets waiting behind its rows, and their projects. */
  unblocks: number;
  unblocksProjects: number;
  /** Its oldest row's flag time. */
  oldest: string | null;
  halting: boolean;
}

export interface NeedsYouDecisions {
  /** Ranked: at most `DECISIONS_SHOWN`, plus each one that stops all work. */
  shown: NeedsYouDecision[];
  /** Decisions left out of `shown`. */
  more: number;
}

const words = (n: number, w: { one: string; many: string }) => `${n} ${n === 1 ? w.one : w.many}`;

type Cluster = (typeof ROUTINE_CLUSTERS)[number];

/** What a decision's rows reach: their projects, the tickets waiting behind them, the oldest flag. */
function reachOf(rows: DecisionRow[], behind: WaitingBehind) {
  const inside = new Set(rows.flatMap((r) => (r.ticketId ? [r.ticketId] : [])));
  // A ticket held up by two of its rows counts once; one inside the decision doesn't count.
  const waiting = new Map<string, string>();
  for (const r of rows)
    for (const w of r.ticketId ? (behind[r.ticketId] ?? []) : [])
      if (!inside.has(w.ticketId)) waiting.set(w.ticketId, w.projectId);
  const since = rows.flatMap((r) => (r.since ? [r.since] : [])).sort();
  return {
    rows,
    projects: new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : []))).size,
    unblocks: waiting.size,
    unblocksProjects: new Set(waiting.values()).size,
    oldest: since[0] ?? null,
    halting: rows.some((r) => r.halting),
  };
}

/** A routine cluster's decision: its listed rows, or (none listed) its count alone. */
const routineDecision = (
  c: Cluster,
  rows: DecisionRow[],
  count: number,
  behind: WaitingBehind,
): NeedsYouDecision => ({
  id: c.id,
  kind: "routine",
  cluster: c.id,
  doAll: hasDoAll(c.id) ? c.id : null,
  text: words(count, c),
  label: null,
  group: c.group,
  count,
  ...reachOf(rows, behind),
});

/** A row that needs Andy's judgement: a decision of its own. */
const judgementDecision = (r: DecisionRow, behind: WaitingBehind): NeedsYouDecision => ({
  id: `row:${r.id}`,
  kind: "judgement",
  cluster: null,
  doAll: null,
  text: r.title,
  label: r.label,
  group: r.group,
  count: 1,
  ...(r.href ? { href: r.href } : {}),
  ...reachOf([r], behind),
});

const QUESTION_WORDS = {
  one: "question with a recommended answer",
  many: "questions with a recommended answer",
};

/** AI-1053: the open questions with a recommended option, across rows: one decision. */
const questionsDecision = (rows: DecisionRow[], behind: WaitingBehind): NeedsYouDecision => {
  const count = rows.reduce((n, r) => n + (r.recommended ?? 0), 0);
  return {
    id: "questions",
    kind: "routine",
    cluster: null,
    doAll: "questions",
    text: words(count, QUESTION_WORDS),
    label: null,
    group: "decide",
    count,
    ...reachOf(rows, behind),
  };
};

/** AI-1053: a judgement row with open questions Take recommended answers. */
const answerable = (r: DecisionRow): boolean =>
  r.cluster === null && !r.halting && (r.recommended ?? 0) > 0;

/** Most tickets waiting behind first, then the oldest flag; an unknown time last. */
export function compareDecisions(a: NeedsYouDecision, b: NeedsYouDecision): number {
  if (a.unblocks !== b.unblocks) return b.unblocks - a.unblocks;
  if (a.oldest === b.oldest) return 0;
  if (a.oldest === null) return 1;
  if (b.oldest === null) return -1;
  return a.oldest.localeCompare(b.oldest);
}

/**
 * The inbox's decisions from its rows. Routine rows group by cluster across projects; a row that
 * needs judgement is its own decision. `counted`: routine clusters whose rows the list doesn't
 * show one by one (config proposals, epics to break down) with their count; one with listed rows
 * is built from them instead. A row that stops all work is never routine-only: its decision shows
 * even past `DECISIONS_SHOWN`.
 */
export function needsYouDecisions(
  rows: readonly DecisionRow[],
  behind: WaitingBehind = {},
  counted: Partial<Record<RoutineCluster, number>> = {},
): NeedsYouDecisions {
  const byCluster = new Map<RoutineCluster, DecisionRow[]>();
  const all: NeedsYouDecision[] = [];
  const recommended = rows.filter(answerable);
  for (const r of rows) {
    if (r.cluster !== null) byCluster.set(r.cluster, [...(byCluster.get(r.cluster) ?? []), r]);
    else if (!(answerable(r) && r.allRecommended)) all.push(judgementDecision(r, behind));
  }
  if (recommended.length > 0) all.push(questionsDecision(recommended, behind));
  for (const c of ROUTINE_CLUSTERS) {
    const listed = byCluster.get(c.id);
    const n = counted[c.id] ?? 0;
    if (listed) all.push(routineDecision(c, listed, listed.length, behind));
    else if (n > 0) all.push(routineDecision(c, [], n, behind));
  }
  // A stable sort: equal decisions keep the list's own order.
  const ranked = all.sort(compareDecisions);
  const shown = ranked.filter((d, i) => i < DECISIONS_SHOWN || d.halting);
  return { shown, more: ranked.length - shown.length };
}
