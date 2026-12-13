import { InMemoryWorkTracker, WorkTrackerError, type Ticket } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { clearMergeHold, mergeHoldFor, notReadyWhy, readyForAndysMerge } from "./merge-hold-flags";

const AT = "2026-12-13T16:00:00.000Z";
const held = (note: string) => ({
  needsAttention: true,
  needsYouReason: { kind: "system" as const, cause: "merge_hold" as const, note, at: AT },
});

describe("readyForAndysMerge (AI-891)", () => {
  it("GivenOnlyAProtectedPath_WhenRead_ThenItIsReady", () => {
    expect(readyForAndysMerge(["protected_path"], ["gate_not_clean", "kept_path"])).toBe(true);
    expect(notReadyWhy(["protected_path"], null)).toBeNull();
  });

  it("GivenNoFlaggedReason_WhenRead_ThenItIsNotAHold", () => {
    expect(readyForAndysMerge([], [])).toBe(false);
  });

  it("GivenAFixOrUpdateStillToCome_WhenRead_ThenItIsNotReadyAndSaysWhy", () => {
    const cases: [string[], Parameters<typeof notReadyWhy>[1], string][] = [
      [["protected_path", "checks_failed"], [], "its checks failed"],
      [["protected_path", "checks_pending"], [], "its checks are running"],
      [["protected_path", "sync_pending"], [], "an update from main is running"],
      [["protected_path"], ["conflicts_with_default_branch"], "it conflicts with main"],
      [["protected_path"], ["open_review_findings"], "a review finding is open"],
      [["protected_path", "draft"], [], "it is a draft"],
    ];
    for (const [gate, verdict, why] of cases) expect(notReadyWhy(gate, verdict)).toBe(why);
  });
});

describe("mergeHoldFor", () => {
  it("GivenNotesNamingPrs_WhenAsked_ThenOnlyThatPrsHoldMatches", () => {
    expect(mergeHoldFor(held("PR #7 is green and only you merge it."), 7)).toBe(true);
    expect(mergeHoldFor(held("PR #70 is green and only you merge it."), 7)).toBe(false);
    expect(mergeHoldFor(held("The PR won't auto-merge (protected_path)."), 7)).toBe(true);
    expect(
      mergeHoldFor(
        {
          needsAttention: true,
          needsYouReason: { kind: "system", cause: "fix_cap", note: "PR #7", at: AT },
        },
        7,
      ),
    ).toBe(false);
  });
});

describe("clearMergeHold", () => {
  async function flagged(note: string): Promise<{ tracker: InMemoryWorkTracker; t: Ticket }> {
    const tracker = new InMemoryWorkTracker();
    const p = await tracker.createProject({ name: "AI", key: "AI", repos: [] });
    const t = await tracker.createTicket(p.id, { type: "chore", title: "x" }, "andy");
    const after = await tracker.updateTicket(p.id, t.id, { fields: held(note) }, "system");
    return { tracker, t: after };
  }

  it("GivenThisPrsHold_WhenCleared_ThenTheTicketLeavesNeedsYouWithAComment", async () => {
    const { tracker, t } = await flagged("PR #7 is green and only you merge it.");
    expect(await clearMergeHold(tracker, t, 7, "its checks failed", new Date(AT))).toBe(true);
    expect((await tracker.getTicket(t.projectId, t.id))?.needsAttention).toBe(false);
    const events = await tracker.listEvents(t.projectId, t.id);
    expect(events.at(-1)?.body).toBe(
      "PR #7 left Needs-you: its checks failed. The platform is fixing it; it comes back for your merge once it is green and doesn't conflict with main.",
    );
  });

  it("GivenTheTicketChangedMeanwhile_WhenCleared_ThenItReportsNothingCleared", async () => {
    const { tracker, t } = await flagged("PR #7 is green and only you merge it.");
    vi.spyOn(tracker, "updateTicket").mockRejectedValueOnce(
      new WorkTrackerError("conflict", "changed"),
    );
    expect(await clearMergeHold(tracker, t, 7, "x", new Date(AT))).toBe(false);
  });

  it("GivenAnotherPrsHold_WhenCleared_ThenNothingChanges", async () => {
    const { tracker, t } = await flagged("PR #70 is green and only you merge it.");
    expect(await clearMergeHold(tracker, t, 7, "x", new Date(AT))).toBe(false);
    expect((await tracker.getTicket(t.projectId, t.id))?.needsAttention).toBe(true);
  });
});
