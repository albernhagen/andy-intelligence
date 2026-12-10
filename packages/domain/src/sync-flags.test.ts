import type { Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { noLongerConflicts, syncFlagFor } from "./sync-flags";

const flagged = (cause: string, note: string) =>
  ({
    needsAttention: true,
    needsYouReason: { kind: "system", cause, note, at: "2026-12-10T13:11:00.000Z" },
  }) as unknown as Pick<Ticket, "needsAttention" | "needsYouReason">;

describe("syncFlagFor (AI-786)", () => {
  it("GivenUpdateFromMainFlags_WhenAskedAboutAPr_ThenOnlyThoseNamingItOrNoPrMatch", () => {
    expect(syncFlagFor(flagged("sync_stopped", "Update from main stopped on PR #725."), 725)).toBe(
      true,
    );
    expect(syncFlagFor(flagged("sync_stopped", "Update from main stopped on PR #72."), 725)).toBe(
      false,
    );
    expect(syncFlagFor(flagged("sync_cap", "Needs you: the PR has had 3 tasks."), 725)).toBe(true);
    expect(syncFlagFor(flagged("merge_failed", "PR #725 couldn't merge."), 725)).toBe(false);
    expect(syncFlagFor({ needsAttention: false, needsYouReason: null }, 725)).toBe(false);
  });
});

describe("noLongerConflicts (AI-786)", () => {
  it("GivenWhatGitHubSays_WhenJudged_ThenOnlyAKnownCleanOpenPrCounts", () => {
    expect(noLongerConflicts({ state: "open", conflicts: false }, null)).toBe(true);
    expect(noLongerConflicts({ state: "open", conflicts: true }, true)).toBe(false);
    expect(noLongerConflicts({ state: "open", conflicts: null }, true)).toBe(true);
    expect(noLongerConflicts({ state: "open", conflicts: null }, false)).toBe(false);
    expect(noLongerConflicts({ state: "open", conflicts: null }, null)).toBe(false);
    expect(noLongerConflicts({ state: "closed", conflicts: false }, null)).toBe(false);
  });
});
