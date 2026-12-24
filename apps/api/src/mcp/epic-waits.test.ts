import { emptyMergeQueue, type MergeQueueEntry, type Project, type Ticket } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { childrenWithWaits, epicCardWaits } from "./epic-waits";
import type { ToolDeps } from "./tool-deps";

const entry = (projectId: string, ticketKey: string) =>
  ({ projectId, ticketKey, number: 1 }) as MergeQueueEntry;
const project = (repos: string[]) => ({ id: "ai", repos }) as unknown as Project;
const ticket = { id: "t1", stage: "ready", touches: [] } as unknown as Ticket;
const child = { id: "t1", key: "AI-1", stage: "ready" as const, openBlockers: [] };

function deps(over: { heldLeases?: () => Promise<unknown[]>; queues?: Record<string, unknown> }) {
  return {
    runs: {
      heldLeases: over.heldLeases ?? (async () => []),
      inFlight: async () => [{ step: "build", ticketKey: "AI-2" }],
    },
    mergeQueues: { get: async (repo: string) => over.queues?.[repo] ?? emptyMergeQueue(repo) },
  } as unknown as ToolDeps;
}

describe("childrenWithWaits", () => {
  it("GivenQueuesInSixRepos_ThenTheSixthRepoIsRead", async () => {
    const repos = ["a/1", "a/2", "a/3", "a/4", "a/5", "a/6"];
    const q = { ...emptyMergeQueue("a/6"), entries: [entry("ops", "OPS-1"), entry("ai", "AI-1")] };
    const [c] = await childrenWithWaits(
      deps({ queues: { "a/6": q } }),
      project(repos),
      [ticket],
      [child],
    );
    expect(c?.queue).toEqual({ position: 1, of: 1 });
  });
  it("GivenBuildsAtTheLimit_ThenWaitIsCap", async () => {
    const p = { ...project([]), epicRunsAtOnce: 1, runsAtOnce: 1 };
    const busy = { ...child, id: "t2", key: "AI-2", stage: "in_progress" as const };
    const [c] = await childrenWithWaits(deps({}), p, [ticket], [child, busy]);
    expect(c?.wait).toEqual({ reason: "cap", by: "AI-2" });
  });
  it("GivenAReadThrows_ThenWaitAndQueueAreNull", async () => {
    const d = deps({
      heldLeases: async () => {
        throw new Error("down");
      },
    });
    const [c] = await childrenWithWaits(d, project(["a/1"]), [ticket], [child]);
    expect(c).toMatchObject({ state: "ready", wait: null, queue: null });
  });
  it("GivenNoProject_ThenWaitAndQueueAreNull", async () => {
    const [c] = await childrenWithWaits(deps({}), null, [ticket], [child]);
    expect(c).toMatchObject({ wait: null, queue: null });
  });
});

describe("epicCardWaits", () => {
  const epic = { id: "e1", key: "AI-9", type: "epic", stage: "in_progress", archived: false };
  const kid = (id: string, key: string, stage: string, blockedBy: string[] = []) =>
    ({
      id,
      key,
      type: "feature",
      stage,
      parentId: "e1",
      blockedBy,
      touches: [],
      archived: false,
      rank: id,
    }) as unknown as Ticket;
  const tickets = [
    epic as unknown as Ticket,
    kid("t1", "AI-1", "in_progress"),
    kid("t3", "AI-3", "ready", ["AI-1"]),
    kid("t4", "AI-4", "ready_for_review"),
    kid("t5", "AI-5", "ready"),
  ];

  it("GivenAReadyTicketBehindABlocker_ThenItsWaitNamesTheBlocker", async () => {
    const waits = await epicCardWaits(deps({}), project([]), tickets);
    expect(waits.find((w) => w.ticketKey === "AI-3")?.wait).toEqual({
      reason: "blocker",
      by: "AI-1",
    });
    expect(waits.some((w) => w.ticketKey === "AI-5")).toBe(false);
  });
  it("GivenAQueuedPr_ThenItsPlaceIsReturned", async () => {
    const q = { ...emptyMergeQueue("a/1"), entries: [entry("ai", "AI-4")] };
    const waits = await epicCardWaits(deps({ queues: { "a/1": q } }), project(["a/1"]), tickets);
    expect(waits.find((w) => w.ticketKey === "AI-4")).toEqual({
      ticketKey: "AI-4",
      wait: null,
      queue: { position: 1, of: 1 },
    });
  });
  it("GivenAReadThrows_ThenReadyTicketsWaitWithNoReason", async () => {
    const d = deps({
      heldLeases: async () => {
        throw new Error("down");
      },
    });
    const waits = await epicCardWaits(d, project(["a/1"]), tickets);
    expect(waits.map((w) => [w.ticketKey, w.wait?.reason])).toEqual([
      ["AI-3", null],
      ["AI-5", null],
    ]);
  });
  it("GivenNoEpic_ThenNothingIsRead", async () => {
    const heldLeases = vi.fn(async () => []);
    const waits = await epicCardWaits(deps({ heldLeases }), project([]), [
      kid("t5", "AI-5", "ready"),
    ]);
    expect(waits).toEqual([]);
    expect(heldLeases).not.toHaveBeenCalled();
  });
});
