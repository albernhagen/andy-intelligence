import type { EventActor, WaitingMerge } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  MERGE_ALL_WEB_ONLY,
  MergeAll,
  type MergeAllOutcome,
  type MergeAllPort,
} from "./needs-you-batch-merge";

const OWNER = "user:u1";

const pr = (n: number, projectId = "ai"): WaitingMerge =>
  ({
    projectId,
    ticketKey: `AI-${n}`,
    ticketTitle: `Thing ${n}`,
    prNumber: n,
    prUrl: `https://github.com/o/r/pull/${n}`,
    reasons: ["kept_path"],
  }) as unknown as WaitingMerge;

const merged: MergeAllOutcome = {
  merged: true,
  queued: false,
  queuePosition: null,
  queueNote: null,
  reasons: [],
};

function setUp(
  waiting: WaitingMerge[],
  merge: (actor: EventActor, m: WaitingMerge) => Promise<MergeAllOutcome> = async () => merged,
) {
  const port = {
    waiting: vi.fn(async () => waiting),
    merge: vi.fn(merge),
  } satisfies MergeAllPort;
  return { port, all: new MergeAll(port) };
}

describe("MergeAll.preview", () => {
  it("GivenWaitingPrs_WhenPreviewed_ThenTheyAreListedInOrderAndNoneIsMerged", async () => {
    const { all, port } = setUp([pr(2), pr(1)]);
    const p = await all.preview(OWNER, null);
    expect(p.cluster).toBe("merge");
    expect(p.rows.map((r) => r.subject.id)).toEqual(["AI-2", "AI-1"]);
    expect(p.rows.every((r) => r.act)).toBe(true);
    expect(port.merge).not.toHaveBeenCalled();
  });

  it("GivenNotTheOwner_WhenPreviewed_ThenForbidden", async () => {
    const { all } = setUp([pr(1)]);
    await expect(all.preview("agent:r1", null)).rejects.toThrow(/only the owner/);
  });
});

describe("MergeAll.run", () => {
  it("GivenTheIdsInAnyOrder_WhenRunFromTheWebApp_ThenTheyMergeInTheGroupsOrder", async () => {
    const { all, port } = setUp([pr(2), pr(1), pr(3)]);
    const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web");
    expect(port.merge.mock.calls.map(([, m]) => m.prNumber)).toEqual([2, 1, 3]);
    expect(port.merge.mock.calls[0]![0]).toBe(OWNER);
    expect(run.results.map((r) => r.outcome)).toEqual(["done", "done", "done"]);
  });

  it("GivenAPrNoLongerWaiting_WhenRun_ThenItIsSkippedAndTheRestMerge", async () => {
    const { all, port } = setUp([pr(1), pr(3)]);
    const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web");
    expect(port.merge).toHaveBeenCalledTimes(2);
    expect(run.results.find((r) => r.subject.id === "AI-2")).toMatchObject({
      outcome: "skipped",
      text: expect.stringContaining("no longer waiting") as unknown,
    });
    expect(run.results.filter((r) => r.outcome === "done")).toHaveLength(2);
  });

  it("GivenAPrTheMergeRefusesOrThrowsOn_WhenRun_ThenItIsSkippedOrFailedWithWhyAndTheRestMerge", async () => {
    const { all } = setUp([pr(1), pr(2), pr(3)], async (_a, m) => {
      if (m.prNumber === 1) {
        return { ...merged, merged: false, reasons: ["conflicts_with_default_branch"] };
      }
      if (m.prNumber === 2) throw new Error("GitHub is not connected");
      return { ...merged, merged: false, queued: true, queuePosition: 2, queueNote: "syncing" };
    });
    const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web");
    expect(run.results).toMatchObject([
      { outcome: "skipped", text: expect.stringContaining("it conflicts with main") as unknown },
      { outcome: "failed", text: expect.stringContaining("GitHub is not connected") as unknown },
      { outcome: "done", text: expect.stringContaining("#2 · syncing") as unknown },
    ]);
  });

  it("GivenARunOverMcp_WhenRun_ThenItRefusesAndMergesNothing", async () => {
    const { all, port } = setUp([pr(1)]);
    await expect(all.run(OWNER, null, ["AI-1"], "mcp")).rejects.toThrow(MERGE_ALL_WEB_ONLY);
    expect(port.merge).not.toHaveBeenCalled();
  });

  it("GivenNotTheOwner_WhenRun_ThenForbiddenAndNothingMerges", async () => {
    const { all, port } = setUp([pr(1)]);
    await expect(all.run("agent:r1", null, ["AI-1"], "web")).rejects.toThrow(/only the owner/);
    expect(port.merge).not.toHaveBeenCalled();
  });
});
