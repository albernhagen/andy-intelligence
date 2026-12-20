import type { Ticket } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { clearSyncFlag, noLongerConflicts, syncFlagFor } from "./sync-flags";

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

describe("clearSyncFlag (AI-786)", () => {
  it("GivenTheCommentWriteFails_WhenCleared_ThenTheFlagStillCountsAsCleared", async () => {
    const ticket = {
      ...flagged("sync_stopped", "Update from main stopped on PR #725."),
      id: "t1",
      projectId: "ai",
      updatedAt: "2026-12-10T13:11:00.000Z",
    } as unknown as Ticket;
    const tracker = {
      listQuestions: vi.fn(async () => []),
      updateTicket: vi.fn(async () => ticket),
      addComment: vi.fn(async () => {
        throw new Error("store down");
      }),
    };
    expect(await clearSyncFlag(tracker as never, ticket, 725, new Date())).toBe(true);
    expect(tracker.updateTicket).toHaveBeenCalledWith(
      "ai",
      "t1",
      expect.objectContaining({ fields: { needsAttention: false, needsYouReason: null } }),
      "system",
    );
  });
});

describe("clearSyncFlag with capReset (AI-866)", () => {
  const ticketWith = (cause: string, note: string) =>
    ({
      ...flagged(cause, note),
      id: "t1",
      projectId: "ai",
      updatedAt: "2026-12-10T13:11:00.000Z",
    }) as unknown as Ticket;
  const trackerFor = (ticket: Ticket) => ({
    listQuestions: vi.fn(async () => []),
    updateTicket: vi.fn(async () => ticket),
    addComment: vi.fn(async () => ticket),
  });

  it("GivenASyncStoppedFlag_WhenTheCapResets_ThenTheFlagStays", async () => {
    const ticket = ticketWith("sync_stopped", "Update from main stopped on PR #725.");
    const tracker = trackerFor(ticket);
    expect(await clearSyncFlag(tracker as never, ticket, 725, new Date(), true)).toBe(false);
    expect(tracker.updateTicket).not.toHaveBeenCalled();
  });

  it("GivenASyncCapFlag_WhenTheCapResets_ThenItIsClearedAndSaysWhy", async () => {
    const ticket = ticketWith("sync_cap", "Needs you: PR #725 has had 3 updates from main.");
    const tracker = trackerFor(ticket);
    expect(await clearSyncFlag(tracker as never, ticket, 725, new Date(), true)).toBe(true);
    expect(tracker.addComment).toHaveBeenCalledWith(
      "ai",
      "t1",
      expect.stringContaining("24-hour cap"),
      "system",
    );
  });
});
