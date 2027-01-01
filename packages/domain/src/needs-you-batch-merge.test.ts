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
    protectedFiles: [".github/workflows/ci.yml"],
  }) as unknown as WaitingMerge;

const merged: MergeAllOutcome = {
  merged: true,
  queued: false,
  queuePosition: null,
  queueNote: null,
  reasons: [],
};

const heads: Record<string, string> = {};
const branches: Record<string, string> = {};
const pins = { "AI-1": "h-AI-1", "AI-2": "h-AI-2", "AI-3": "h-AI-3" };

function setUp(
  waiting: WaitingMerge[],
  merge: (actor: EventActor, m: WaitingMerge) => Promise<MergeAllOutcome> = async () => merged,
) {
  const port = {
    waiting: vi.fn(async () => waiting),
    head: vi.fn(async (m: WaitingMerge) => ({
      sha: heads[m.ticketKey] ?? `h-${m.ticketKey}`,
      branch: branches[m.ticketKey] ?? `${m.ticketKey}/work`,
    })),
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
    expect(p.rows[0]!.text).toContain("touches an owner-merge file");
    expect(p.rows[0]!.text).toContain(".github/workflows/ci.yml");
    expect(p.rows.map((r) => r.pin)).toEqual(["h-AI-2", "h-AI-1"]);
    expect(port.merge).not.toHaveBeenCalled();
  });

  it("GivenNotTheOwner_WhenPreviewed_ThenForbidden", async () => {
    const { all } = setUp([pr(1)]);
    await expect(all.preview("agent:r1", null)).rejects.toThrow(/only the owner/);
  });
});

describe("MergeAll and Autopilot's docs PRs (AI-1463)", () => {
  it("GivenADocsPrAutopilotOpened_WhenPreviewedAndRun_ThenItIsLeftOutAndTheRestMerge", async () => {
    const { all, port } = setUp([pr(1), pr(2), pr(3)]);
    branches["AI-1"] = "docs/ai-autopilot-20261231-r1";
    branches["AI-3"] = "docs/ai-20261231-r2";
    try {
      const p = await all.preview(OWNER, null);
      expect(p.rows.map((r) => r.act)).toEqual([false, true, true]);
      expect(p.rows[0]).toMatchObject({ pin: null, text: expect.stringContaining("Left out") });
      expect(p.rows[1]!.text).toContain("merges first");
      // Asked for anyway, with the right head: still not merged.
      const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web", pins);
      expect(port.merge.mock.calls.map(([, m]) => m.prNumber)).toEqual([2, 3]);
      expect(run.results[0]).toMatchObject({
        outcome: "skipped",
        text: expect.stringContaining("Left out") as unknown,
      });
    } finally {
      delete branches["AI-1"];
      delete branches["AI-3"];
    }
  });
});

describe("MergeAll and PRs being updated from main (AI-1578)", () => {
  it("GivenAPrBeingUpdated_WhenPreviewedAndRun_ThenItIsLeftOut", async () => {
    const { all, port } = setUp([{ ...pr(1), state: "updating" }, pr(2)]);
    const p = await all.preview(OWNER, null);
    expect(p.rows.map((r) => r.subject.id)).toEqual(["AI-2"]);
    const run = await all.run(OWNER, null, ["AI-1", "AI-2"], "web", pins);
    expect(port.merge.mock.calls.map(([, m]) => m.prNumber)).toEqual([2]);
    expect(run.results.map((r) => r.outcome)).toEqual(["done", "skipped"]);
  });

  it("GivenAPrTheFirstMergeMakesConflict_WhenRun_ThenItIsLeftOutNotMerged", async () => {
    const { all, port } = setUp([pr(1), pr(2)]);
    port.head.mockImplementation(async (m) => ({
      sha: `h-${m.ticketKey}`,
      branch: "x",
      conflicts: m.prNumber === 2 && port.merge.mock.calls.length > 0,
    }));
    const run = await all.run(OWNER, null, ["AI-1", "AI-2"], "web", pins);
    expect(port.merge.mock.calls.map(([, m]) => m.prNumber)).toEqual([1]);
    expect(run.results[1]).toMatchObject({
      outcome: "skipped",
      text: expect.stringContaining("is being updated") as unknown,
    });
  });
});

describe("MergeAll.run", () => {
  it("GivenAPrWhoseHeadMovedAfterThePreview_WhenRun_ThenItIsSkippedNotMerged", async () => {
    const { all, port } = setUp([pr(1), pr(2)]);
    const p = await all.preview(OWNER, null);
    const shown = Object.fromEntries(p.rows.map((r) => [r.subject.id, r.pin ?? ""]));
    heads["AI-1"] = "pushed-later";
    try {
      const run = await all.run(OWNER, null, ["AI-1", "AI-2"], "web", shown);
      expect(port.merge.mock.calls.map(([, m]) => m.prNumber)).toEqual([2]);
      expect(run.results[0]).toMatchObject({
        outcome: "skipped",
        text: expect.stringContaining("head commit changed") as unknown,
      });
    } finally {
      delete heads["AI-1"];
    }
  });

  it("GivenNoPin_WhenRun_ThenThePrIsSkipped", async () => {
    const { all, port } = setUp([pr(1)]);
    const run = await all.run(OWNER, null, ["AI-1"], "web");
    expect(run.results[0]?.outcome).toBe("skipped");
    expect(port.merge).not.toHaveBeenCalled();
  });

  it("GivenTheIdsInAnyOrder_WhenRunFromTheWebApp_ThenTheyMergeInTheGroupsOrder", async () => {
    const { all, port } = setUp([pr(2), pr(1), pr(3)]);
    const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web", pins);
    expect(port.merge.mock.calls.map(([, m]) => m.prNumber)).toEqual([2, 1, 3]);
    expect(port.merge.mock.calls[0]![0]).toBe(OWNER);
    expect(run.results.map((r) => r.outcome)).toEqual(["done", "done", "done"]);
  });

  it("GivenAPrNoLongerWaiting_WhenRun_ThenItIsSkippedAndTheRestMerge", async () => {
    const { all, port } = setUp([pr(1), pr(3)]);
    const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web", pins);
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
    const run = await all.run(OWNER, null, ["AI-1", "AI-2", "AI-3"], "web", pins);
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
