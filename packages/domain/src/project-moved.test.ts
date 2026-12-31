import type { Run, StoredPrOutcome } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { projectMoved } from "./project-stall-reads";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const run = { executor: {}, createdAt: "2026-12-31T08:00:00.000Z" } as Run;
const refused = { ...run, executor: null } as Run;
const old = { ...run, createdAt: "2026-12-30T08:00:00.000Z" } as Run;
const merged = {} as StoredPrOutcome;

/** Stores that answer with what each read found, and count the reads. */
function reads(o: {
  active?: Run[];
  ended?: Run[];
  endedComplete?: boolean;
  merges?: StoredPrOutcome[];
  mergesComplete?: boolean;
}) {
  const asked: string[] = [];
  return {
    asked,
    runs: {
      listActive: async () => (asked.push("active"), o.active ?? []),
      listEndedBetween: async (_p: string, from: string) => {
        asked.push(`ended since ${from}`);
        return { runs: o.ended ?? [], complete: o.endedComplete ?? true };
      },
    },
    prs: {
      listMergedBetween: async () => (
        asked.push("merges"),
        { outcomes: o.merges ?? [], complete: o.mergesComplete ?? true }
      ),
    },
  };
}

// AI-1460: "Project stalled" is only for a project that stopped.
describe("projectMoved", () => {
  it("GivenNoTaskAndNoMergeInADay_WhenAsked_ThenItStopped", async () => {
    expect(await projectMoved(reads({ active: [refused], ended: [refused, old] }), "ai", NOW)).toBe(
      false,
    );
    const r = reads({});
    expect(await projectMoved(r, "ai", NOW)).toBe(false);
    expect(r.asked).toEqual(["active", "ended since 2026-12-30T12:00:00.000Z", "merges"]);
    expect(await projectMoved({ ...reads({}), prs: null }, "ai", NOW)).toBe(false);
  });

  it("GivenARunningTask_WhenAsked_ThenItMovedAndNothingElseIsRead", async () => {
    const r = reads({ active: [run] });
    expect(await projectMoved(r, "ai", NOW)).toBe(true);
    expect(r.asked).toEqual(["active"]);
  });

  it.each([
    ["an ended task", { ended: [run] }],
    ["a merge", { merges: [merged] }],
    ["tasks past the read cap", { endedComplete: false }],
    ["merges past the read cap", { mergesComplete: false }],
  ])("Given %s in the last day, WhenAsked_ThenItMoved", async (_what, found) => {
    expect(await projectMoved(reads(found), "ai", NOW)).toBe(true);
  });
});
