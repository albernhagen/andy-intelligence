import type {
  OutcomeGap,
  OutcomeNumber,
  StoredRunDay,
  TicketEvent,
  WeekOutcomes,
} from "@andy/contracts";
import { round } from "./dashboard-days";

/**
 * The weekly outcome numbers (AI-1067): whether agent work holds up, one line per project.
 * Pure: computed from the week's stored daily agent-task records (AI-624) and the stage moves
 * the dashboard already replays (AI-625), and each bug's source ticket (AI-1198). Nothing new is
 * stored but the daily PR outcome sums.
 */

export interface WeekOutcomeInput {
  /** The week's daily records, of one project or several. */
  days: readonly StoredRunDay[];
  /** False when a read cap or a failed read left some of the week's daily records out. */
  daysComplete: boolean;
  /** Stage moves made this week, epics left out (their moves are their tickets'). */
  moves: readonly Pick<TicketEvent, "data">[];
  /** False when a read cap left some tickets' stage moves out. */
  movesComplete: boolean;
  /** Fix tasks ended this week. */
  fixTasks: number;
  /** Estimated agent-task cost this week, in USD. */
  costUsd: number;
  /** Median hours from Ready to Done for tickets done this week; null with none. */
  readyToDoneMedian: number | null;
  /**
   * AI-1198: bug tickets made this week whose source ticket was Done when the bug was made,
   * replayed from the same stage moves (so a capped read leaves it unread).
   */
  bugsFromMerged: number;
  /** Times a ticket, epics included, was flagged Needs-you this week (AI-1184). */
  needsYouRaises: number;
}

const value = (v: number): OutcomeNumber => ({ value: v, gap: null });
const gap = (g: OutcomeGap): OutcomeNumber => ({ value: null, gap: g });
const ratio = (top: number, bottom: number, digits: number): OutcomeNumber =>
  bottom === 0 ? gap("nothing_merged") : value(round(top / bottom, digits));

export function weekOutcomes(input: WeekOutcomeInput): WeekOutcomes {
  const daysRead = input.daysComplete && input.days.every((d) => d.outcomes !== null);
  const sum = (f: (o: NonNullable<StoredRunDay["outcomes"]>) => number) =>
    input.days.reduce((n, d) => n + (d.outcomes ? f(d.outcomes) : 0), 0);
  const fromDays = (n: () => OutcomeNumber) => (daysRead ? n() : gap("not_read"));
  const fromMoves = (n: () => OutcomeNumber) => (input.movesComplete ? n() : gap("not_read"));
  const done = input.moves.filter((m) => m.data.to === "done").length;
  // A verify task that finds a criterion failing on the deployed app sends the ticket back.
  const sentBack = input.moves.filter(
    (m) => m.data.from === "verifying" && m.data.to !== "done" && m.data.to !== "cancelled",
  ).length;
  return {
    cleanMergeShare: fromDays(() =>
      ratio(
        sum((o) => o.agentPrsNoHandCommit),
        sum((o) => o.agentPrsMerged),
        3,
      ),
    ),
    fixTasksPerPr: fromDays(() =>
      ratio(
        input.fixTasks,
        sum((o) => o.mergedPrs),
        2,
      ),
    ),
    postDeployFailures: fromMoves(() => value(sentBack)),
    bugsFromMerged: fromMoves(() => value(input.bugsFromMerged)),
    reverts: fromDays(() => value(sum((o) => o.reverts))),
    readyToMergedHours: fromMoves(() =>
      input.readyToDoneMedian !== null
        ? value(input.readyToDoneMedian)
        : // Tickets done with no Ready move to measure from: not the same as nothing merged.
          gap(done > 0 ? "no_start" : "nothing_merged"),
    ),
    costPerMerged:
      daysRead && input.movesComplete ? ratio(input.costUsd, done, 2) : gap("not_read"),
    needsYouPerDone: fromMoves(() => ratio(input.needsYouRaises, done, 2)),
  };
}
