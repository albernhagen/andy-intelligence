import { NO_COST, type CostTotals, type Ticket } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { DomainError } from "./errors";
import {
  MAX_EPIC_BLOCKER_PROJECTS,
  dependencyOrder,
  epicChildren,
  readEpicRollup,
} from "./epic-rollup";
import type { ProjectCosts } from "./ticket-costs";

const ticket = (n: number, over: Partial<Ticket> = {}): Ticket =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Ticket ${n}`,
    type: "feature",
    parentId: "t0",
    stage: "backlog",
    rank: String(n).padStart(10, "0"),
    size: "M",
    archived: false,
    blockedBy: [],
    upNextRank: null,
    risk: null,
    confidence: null,
    productImpact: null,
    architectureImpact: null,
    ...over,
  }) as Ticket;

const epic = ticket(0, { type: "epic", parentId: null, title: "The epic" });
const stored = (byTicket: Record<string, Partial<CostTotals>>, complete = true): ProjectCosts => ({
  byTicket: new Map(Object.entries(byTicket).map(([id, t]) => [id, { ...NO_COST, ...t }])),
  complete,
});
const noRuns = async () => stored({});
const noTickets = async () => [];

describe("epic roll-up (AI-85)", () => {
  it("GivenAChildBlockedByALaterRankedSibling_WhenOrdered_ThenItComesAfterItsBlocker", () => {
    const a = ticket(1, { blockedBy: ["t3"] });
    const b = ticket(2);
    const c = ticket(3);
    expect(dependencyOrder([a, b, c]).map((t) => t.key)).toEqual(["AI-2", "AI-3", "AI-1"]);
  });

  it("GivenAChain_WhenOrdered_ThenEachFollowsItsBlocker", () => {
    const a = ticket(1, { blockedBy: ["t2"] });
    const b = ticket(2, { blockedBy: ["t3"] });
    const c = ticket(3);
    expect(dependencyOrder([a, b, c]).map((t) => t.key)).toEqual(["AI-3", "AI-2", "AI-1"]);
  });

  it("GivenABlockerNamedByKey_WhenOrdered_ThenTheChildComesAfterIt", () => {
    const a = ticket(1, { blockedBy: ["AI-2"] });
    const b = ticket(2);
    expect(dependencyOrder([a, b]).map((t) => t.key)).toEqual(["AI-2", "AI-1"]);
  });

  it("GivenABlockerInAnotherProject_WhenRolledUp_ThenItsStageIsReadOnceAndADoneOneIsNotOpen", async () => {
    const tickets = [
      epic,
      ticket(1, { blockedBy: ["OPS-1", "OPS-2"] }),
      ticket(2, { blockedBy: ["OPS-2"] }),
    ];
    const ops = [
      ticket(101, { projectId: "ops", key: "OPS-1", stage: "done", parentId: null }),
      ticket(102, { projectId: "ops", key: "OPS-2", stage: "in_progress", parentId: null }),
    ];
    const read: string[] = [];

    const rollup = await readEpicRollup(epic, tickets, noRuns, async (p) => {
      read.push(p);
      return p === "ops" ? ops : [];
    });

    expect(read).toEqual(["ops"]);
    expect(rollup.children.map((c) => c.openBlockers)).toEqual([["OPS-2"], ["OPS-2"]]);
  });

  it("GivenBlockersInMoreProjectsThanTheCap_WhenRolledUp_ThenOnlyTheCapIsReadAndTheRestAreOpen", async () => {
    const keys = Array.from({ length: MAX_EPIC_BLOCKER_PROJECTS + 1 }, (_, i) => `P${i}-1`);
    const read: string[] = [];

    const rollup = await readEpicRollup(
      epic,
      [epic, ticket(1, { blockedBy: keys })],
      noRuns,
      async (p) => {
        read.push(p);
        return [];
      },
    );

    expect(read).toHaveLength(MAX_EPIC_BLOCKER_PROJECTS);
    expect(rollup.children[0]!.openBlockers).toEqual(keys);
  });

  it("GivenACycle_WhenOrdered_ThenItsTicketsFollowInRankOrder", () => {
    const a = ticket(1, { blockedBy: ["t2"] });
    const b = ticket(2, { blockedBy: ["t1"] });
    const c = ticket(3);
    expect(dependencyOrder([a, b, c]).map((t) => t.key)).toEqual(["AI-3", "AI-1", "AI-2"]);
  });

  it("GivenChildrenAndOtherTickets_WhenListed_ThenOnlyUnarchivedChildrenWithOpenBlockers", () => {
    const outside = ticket(9, { parentId: null, stage: "in_progress" });
    const doneBlocker = ticket(8, { parentId: null, stage: "done" });
    const child = ticket(1, { blockedBy: ["t9", "t8", "gone"] });
    const archived = ticket(2, { stage: "done", archived: true });

    const children = epicChildren(epic, [epic, outside, doneBlocker, child, archived]);

    expect(children).toEqual([
      {
        id: "t1",
        key: "AI-1",
        title: "Ticket 1",
        type: "feature",
        stage: "backlog",
        size: "M",
        openBlockers: ["AI-9", "gone"],
      },
    ]);
  });

  it("GivenDoneOpenAndCancelledChildren_WhenRolledUp_ThenProgressAndCostExcludeCancelled", async () => {
    const tickets = [
      epic,
      ticket(1, { stage: "done" }),
      ticket(2, { stage: "in_progress" }),
      ticket(3, { stage: "cancelled" }),
    ];
    const costs = stored({
      t1: {
        subscriptionCostUsd: 1.25,
        tokensIn: 900,
        tokensOut: 100,
        completedRuns: 2,
        unknownRuns: 1,
      },
      t2: { paidCostUsd: 0.5, tokensIn: 50, tokensOut: 5, completedRuns: 1 },
      t3: { paidCostUsd: 9, completedRuns: 4 },
      other: { paidCostUsd: 7, completedRuns: 1 },
    });
    const read: string[] = [];

    const rollup = await readEpicRollup(
      epic,
      tickets,
      async (p, ids) => {
        read.push(`${p}: ${[...ids].sort().join(",")}`);
        return costs;
      },
      noTickets,
    );

    // Cancelled children are not asked for.
    expect(read).toEqual(["ai: t1,t2"]);
    expect(rollup.progress).toEqual({ done: 1, total: 2 });
    expect(rollup.cost).toEqual({
      paidCostUsd: 0.5,
      subscriptionCostUsd: 1.25,
      estimatedCostUsd: 1.75,
      tokensIn: 950,
      tokensOut: 105,
      completedRuns: 3,
      unknownRuns: 1,
    });
    expect(rollup).toMatchObject({ costedChildren: 2, partial: false });
  });

  it("GivenStoredTotalsThatMayMissTasks_WhenRolledUp_ThenItSaysPartial", async () => {
    const costs = stored({ t1: { paidCostUsd: 1, completedRuns: 1 } }, false);

    const rollup = await readEpicRollup(epic, [epic, ticket(1)], async () => costs, noTickets);

    expect(rollup.cost.paidCostUsd).toBe(1);
    expect(rollup.partial).toBe(true);
  });

  it("GivenAFeature_WhenRolledUp_ThenRefused", async () => {
    const feature = ticket(1);
    await expect(readEpicRollup(feature, [feature], noRuns, noTickets)).rejects.toBeInstanceOf(
      DomainError,
    );
  });

  it("GivenAnEpicWithNoChildren_WhenRolledUp_ThenEmptyAndNotPartial", async () => {
    expect(await readEpicRollup(epic, [epic], noRuns, noTickets)).toEqual({
      children: [],
      progress: { done: 0, total: 0 },
      cost: { ...NO_COST, estimatedCostUsd: 0 },
      costedChildren: 0,
      partial: false,
      attention: null,
    });
  });

  it("GivenScoredChildren_WhenRolledUp_ThenTheHighestAttentionOfThoseNotCancelled", async () => {
    const tickets = [
      epic,
      ticket(1, { risk: "low" }),
      ticket(2, { productImpact: "medium" }),
      ticket(3, { risk: "high", stage: "cancelled" }),
      ticket(4, { risk: "high", archived: true }),
      ticket(5, { risk: "high", parentId: null }),
    ];

    expect((await readEpicRollup(epic, tickets, noRuns, noTickets)).attention).toBe("medium");
  });

  it("GivenNoScoredChild_WhenRolledUp_ThenAttentionIsNull", async () => {
    const rollup = await readEpicRollup(epic, [epic, ticket(1), ticket(2)], noRuns, noTickets);
    expect(rollup.attention).toBeNull();
  });
});
