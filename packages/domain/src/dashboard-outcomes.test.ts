import type { StoredRunDay } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { dayOutcomes } from "./dashboard-days";
import { weekOutcomes, type WeekOutcomeInput } from "./dashboard-outcomes";

const day = (outcomes: StoredRunDay["outcomes"]) => ({ outcomes }) as StoredRunDay;
const move = (from: string, to: string) => ({ data: { from, to } });

const input = (over: Partial<WeekOutcomeInput> = {}): WeekOutcomeInput => ({
  days: [
    day({ mergedPrs: 2, agentPrsMerged: 3, agentPrsNoHandCommit: 2, reverts: 1 }),
    day({ mergedPrs: 2, agentPrsMerged: 1, agentPrsNoHandCommit: 1, reverts: 0 }),
  ],
  daysComplete: true,
  moves: [
    move("ready_for_review", "verifying"),
    move("verifying", "done"),
    move("verifying", "in_progress"),
    move("verifying", "cancelled"),
    move("in_progress", "done"),
  ],
  movesComplete: true,
  fixTasks: 2,
  costUsd: 5,
  readyToDoneMedian: 7.5,
  bugsFromMerged: 2,
  needsYouRaises: 3,
  ...over,
});

describe("weekOutcomes (AI-1067)", () => {
  it("GivenAWeekOfRecordsAndMoves_WhenComputed_ThenTheEightNumbersMatch", () => {
    expect(weekOutcomes(input())).toEqual({
      cleanMergeShare: { value: 0.75, gap: null },
      fixTasksPerPr: { value: 0.5, gap: null },
      postDeployFailures: { value: 1, gap: null },
      bugsFromMerged: { value: 2, gap: null },
      reverts: { value: 1, gap: null },
      readyToMergedHours: { value: 7.5, gap: null },
      costPerMerged: { value: 2.5, gap: null },
      needsYouPerDone: { value: 1.5, gap: null },
    });
  });

  it("GivenNothingMerged_WhenComputed_ThenTheRatiosAreUnavailableWithTheReason", () => {
    const out = weekOutcomes(
      input({
        days: [day({ mergedPrs: 0, agentPrsMerged: 0, agentPrsNoHandCommit: 0, reverts: 0 })],
        moves: [],
        readyToDoneMedian: null,
        bugsFromMerged: 0,
      }),
    );

    expect(out.cleanMergeShare).toEqual({ value: null, gap: "nothing_merged" });
    expect(out.fixTasksPerPr).toEqual({ value: null, gap: "nothing_merged" });
    expect(out.readyToMergedHours).toEqual({ value: null, gap: "nothing_merged" });
    expect(out.costPerMerged).toEqual({ value: null, gap: "nothing_merged" });
    expect(out.needsYouPerDone).toEqual({ value: null, gap: "nothing_merged" });
    expect(out.reverts).toEqual({ value: 0, gap: null });
    expect(out.postDeployFailures).toEqual({ value: 0, gap: null });
    expect(out.bugsFromMerged).toEqual({ value: 0, gap: null });
  });

  it("GivenTicketsDoneWithNoReadyMove_WhenComputed_ThenTheMedianSaysNoStartNotNothingMerged", () => {
    const out = weekOutcomes(input({ readyToDoneMedian: null }));

    expect(out.readyToMergedHours).toEqual({ value: null, gap: "no_start" });
    expect(out.costPerMerged).toEqual({ value: 2.5, gap: null });
  });

  it("GivenADayRecordFromBeforeOutcomes_WhenComputed_ThenItsNumbersSayNotRead", () => {
    const out = weekOutcomes(input({ days: [day(null)] }));

    expect(out.cleanMergeShare.gap).toBe("not_read");
    expect(out.reverts.gap).toBe("not_read");
    expect(out.costPerMerged.gap).toBe("not_read");
    expect(out.postDeployFailures).toEqual({ value: 1, gap: null });
  });

  it("GivenCappedStageMoves_WhenComputed_ThenTheMoveNumbersSayNotRead", () => {
    const out = weekOutcomes(input({ movesComplete: false }));

    expect(out.postDeployFailures.gap).toBe("not_read");
    expect(out.readyToMergedHours.gap).toBe("not_read");
    expect(out.bugsFromMerged.gap).toBe("not_read");
    expect(out.needsYouPerDone.gap).toBe("not_read");
    expect(out.cleanMergeShare.value).toBe(0.75);
  });
});

describe("dayOutcomes (AI-1067)", () => {
  it("GivenClosedAgentPrs_WhenSummed_ThenMergedHandCommitsAndRevertsAreCounted", () => {
    const m = (andyCommits: number | null) => ({ andyCommits }) as never;
    expect(
      dayOutcomes(
        [
          { outcome: "merged_clean", metrics: m(0) },
          { outcome: "reworked", metrics: m(2) },
          { outcome: "reverted", metrics: m(0) },
          // Closed unmerged, still open, or hand commits not counted: not a merged agent PR.
          { outcome: "failed", metrics: m(0) },
          { outcome: null, metrics: null },
          { outcome: "reworked", metrics: m(null) },
        ],
        4,
      ),
    ).toEqual({ mergedPrs: 4, agentPrsMerged: 3, agentPrsNoHandCommit: 2, reverts: 1 });
  });
});
