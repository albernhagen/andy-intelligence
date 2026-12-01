import { NO_COST, type BoardTicket, type Project, type Size, type Stage } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  CostEstimates,
  MAX_ESTIMATE_PROJECTS,
  NO_ESTIMATES,
  estimateModel,
  estimatesOrNone,
  remainingEstimate,
  sizeSamples,
  sumRemaining,
  ticketEstimate,
} from "./cost-estimate";

const cost = (usd: number, unknownRuns = 0) => ({
  ...NO_COST,
  subscriptionCostUsd: usd,
  completedRuns: 1 + unknownRuns,
  unknownRuns,
});

const ticket = (
  size: Size | null,
  stage: Stage,
  usd: number | null = null,
  over: Partial<BoardTicket> = {},
) =>
  ({
    type: "feature",
    stage,
    size,
    archived: false,
    ...over,
    summary: { cost: usd === null ? null : cost(usd) },
  }) as BoardTicket;

const done = (size: Size | null, usd: number | null) => ticket(size, "done", usd);
const M_RANGE = { lowUsd: 2, highUsd: 4, samples: 5, from: "project" as const };

describe("cost estimates (AI-457)", () => {
  it("GivenFinishedTickets_WhenSampled_ThenOnlyDoneSizedTicketsWithAKnownCostCount", () => {
    const samples = sizeSamples([
      done("M", 2),
      done("S", 0.5),
      done(null, 9),
      done("M", null),
      ticket("M", "in_progress", 9),
      ticket("M", "cancelled", 9),
      ticket("M", "done", 9, { type: "epic" }),
      // One agent task reported no cost: the ticket would look cheaper than it was.
      { ...done("L", 1), summary: { cost: cost(1, 1) } } as BoardTicket,
    ]);

    expect(samples).toEqual({ S: [0.5], M: [2], L: [] });
  });

  it("GivenFiveSamples_WhenModelled_ThenTheRangeIsTheMiddleHalf_AndARunawayDoesNotSetIt", () => {
    const model = estimateModel({ S: [], M: [3, 1, 2, 4, 100], L: [1, 2] });

    expect(model.M).toEqual({ lowUsd: 2, highUsd: 4, samples: 5, from: "project" });
    // Fewer than three finished tickets: no estimate.
    expect(model.L).toBeNull();
    expect(model.S).toBeNull();
  });

  it("GivenTooFewInTheProject_WhenAllProjectsHaveEnough_ThenThatSizeComesFromAll", () => {
    const own = { S: [1, 1, 1], M: [2], L: [] };
    const all = { S: [1, 1, 1, 50], M: [2, 4, 6], L: [9] };

    const model = estimateModel(own, all);

    expect(model.S).toMatchObject({ highUsd: 1, samples: 3, from: "project" });
    expect(model.M).toEqual({ lowUsd: 3, highUsd: 5, samples: 3, from: "all" });
    expect(model.L).toBeNull();
  });

  it("GivenATicket_WhenEstimated_ThenOnlyAnUnfinishedSizedTicketGetsItsSizesRange", () => {
    const model = { ...NO_ESTIMATES, M: M_RANGE };

    expect(ticketEstimate(ticket("M", "backlog"), model)).toEqual(M_RANGE);
    expect(ticketEstimate(ticket("M", "in_progress"), model)).toEqual(M_RANGE);
    expect(ticketEstimate(ticket(null, "backlog"), model)).toBeNull();
    expect(ticketEstimate(ticket("S", "backlog"), model)).toBeNull();
    expect(ticketEstimate(ticket("M", "done"), model)).toBeNull();
    expect(ticketEstimate(ticket("M", "cancelled"), model)).toBeNull();
    expect(ticketEstimate(ticket("M", "backlog", null, { archived: true }), model)).toBeNull();
    expect(ticketEstimate(ticket("M", "backlog", null, { type: "epic" }), model)).toBeNull();
  });

  it("GivenUnfinishedTickets_WhenRemainingIsSummed_ThenSpentComesOff_NeverBelowZero_AndTheRestAreCounted", () => {
    const model = { ...NO_ESTIMATES, M: M_RANGE };

    const remaining = remainingEstimate(
      [
        ticket("M", "backlog"),
        ticket("M", "in_progress", 3),
        ticket("M", "ready_for_review", 10),
        ticket("S", "backlog"),
        ticket(null, "ready"),
        done("M", 3),
        ticket("M", "cancelled"),
      ],
      model,
    );

    // 2 to 4, then 0 to 1 (3 spent), then nothing (already past the range).
    expect(remaining).toEqual({
      remainingLowUsd: 2,
      remainingHighUsd: 5,
      estimatedTickets: 3,
      unestimatedTickets: 2,
    });
    expect(sumRemaining([remaining, remaining])).toEqual({
      remainingLowUsd: 4,
      remainingHighUsd: 10,
      estimatedTickets: 6,
      unestimatedTickets: 4,
    });
  });
});

describe("CostEstimates reader (AI-457)", () => {
  const project = (id: string): Project => ({ id, key: id.toUpperCase() }) as Project;
  const reader = (boards: Record<string, BoardTicket[]>) => {
    const read: string[] = [];
    const estimates = new CostEstimates(
      {
        async tickets(id) {
          read.push(id);
          return boards[id] ?? [];
        },
      },
      { listProjects: async () => Object.keys(boards).map(project) },
    );
    return { estimates, read };
  };
  const three = (size: Size, usd: number) => [done(size, usd), done(size, usd), done(size, usd)];
  const all = async () => true;

  it("GivenEnoughOfEverySizeInTheProject_WhenRead_ThenNoOtherProjectIsRead", async () => {
    const { estimates, read } = reader({
      ai: [...three("S", 1), ...three("M", 2), ...three("L", 3)],
      medi: three("M", 50),
    });

    const model = await estimates.model("ai", all);

    expect(read).toEqual(["ai"]);
    expect(model.M).toMatchObject({ lowUsd: 2, highUsd: 2, from: "project" });
  });

  it("GivenASizeWithTooFew_WhenRead_ThenOnlyReadableProjectsFillIt", async () => {
    const { estimates, read } = reader({
      ai: [...three("S", 1), done("M", 2)],
      medi: [done("M", 4), done("M", 6)],
      secret: three("M", 500),
    });

    const model = await estimates.model("ai", async (id) => id === "medi", [
      ...three("S", 1),
      done("M", 2),
    ]);

    // The caller passed this project's board, and may not read `secret`.
    expect(read).toEqual(["medi"]);
    expect(model.M).toEqual({ lowUsd: 3, highUsd: 5, samples: 3, from: "all" });
    expect(model.S).toMatchObject({ from: "project" });
    expect(model.L).toBeNull();
  });

  it("GivenMoreProjectsThanTheCap_WhenRead_ThenOnlyTheFirstByKeyAreRead", async () => {
    const boards: Record<string, BoardTicket[]> = { ai: [] };
    for (let i = 0; i < MAX_ESTIMATE_PROJECTS + 5; i += 1)
      boards[`p${String(i).padStart(3, "0")}`] = [];
    const { estimates, read } = reader(boards);

    await estimates.model("ai", all, []);

    // AI's own board counts toward the cap and was passed in, so it is not read again.
    expect(read).toHaveLength(MAX_ESTIMATE_PROJECTS - 1);
    expect(read).not.toContain(`p${String(MAX_ESTIMATE_PROJECTS).padStart(3, "0")}`);
  });

  it("GivenOnePoolForManyProjects_WhenEachIsModelled_ThenTheOtherBoardsAreReadOnce_AndEachLeavesItselfOut", async () => {
    const { estimates, read } = reader({
      ai: three("M", 2),
      medi: three("M", 10),
      ops: [],
    });
    const pool = estimates.pool(all);

    const [ai, medi, ops] = await Promise.all([
      pool.model("ai", three("M", 2)),
      pool.model("medi", three("M", 10)),
      pool.model("ops", []),
    ]);

    // Each caller passed its own board, so the pool read none again.
    expect(read).toEqual([]);
    expect(ai.M).toMatchObject({ highUsd: 2, from: "project" });
    expect(medi.M).toMatchObject({ highUsd: 10, from: "project" });
    expect(ops.M).toMatchObject({ lowUsd: 2, highUsd: 10, samples: 6, from: "all" });
  });

  it("GivenManyProjects_WhenTheFirstBatchHasEnoughReadable_ThenNoMoreAccessChecksRun", async () => {
    const boards: Record<string, BoardTicket[]> = {};
    for (let i = 0; i < MAX_ESTIMATE_PROJECTS * 3; i += 1)
      boards[`p${String(i).padStart(3, "0")}`] = [];
    const { estimates } = reader(boards);
    const asked: string[] = [];

    await estimates.model("x", async (id) => (asked.push(id), true), []);

    expect(asked).toHaveLength(MAX_ESTIMATE_PROJECTS);
  });

  it("GivenAFailedRead_WhenWrapped_ThenItIsLogged_AndNothingIsEstimated", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const model = await estimatesOrNone(Promise.reject(new Error("down")), "mcp-board", "ai");
    const logged = log.mock.calls.map(([line]) => JSON.parse(String(line)) as object);
    log.mockRestore();

    expect(model).toEqual(NO_ESTIMATES);
    expect(logged).toEqual([
      {
        severity: "ERROR",
        message: "cost estimates not read; none shown",
        component: "mcp-board",
        projectId: "ai",
        error: "Error: down",
      },
    ]);
  });
});
