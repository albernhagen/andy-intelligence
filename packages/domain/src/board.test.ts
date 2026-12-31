import {
  InMemoryRunStore,
  InMemoryTicketCostStore,
  InMemoryWorkTracker,
  type BoardTicket,
  type Stage,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BoardReader, MAX_PR_LOOKUPS, boardLanes, showsVerifyingLane } from "./board";
import { TicketCosts, recordCostsOnRunEnd } from "./ticket-costs";

const NOW = new Date("2026-11-05T12:00:00.000Z");
const route = { harness: "claude-code", provider: "claude-sub", model: "sonnet" } as const;

describe("BoardReader", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let board: BoardReader;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    board = new BoardReader(tracker, runs);
    await tracker.createProject({ name: "AI", key: "AI" });
  });

  const newRun = (ticketId: string) =>
    runs.create({ projectId: "ai", ticketId, step: "refine", route, tier: null });

  it("GivenATicketWithNothingGoingOn_WhenRead_ThenItsSummaryIsEmpty", async () => {
    await tracker.createTicket("ai", { title: "Quiet" }, "andy");

    expect((await board.tickets("ai"))[0]?.summary).toEqual({
      worker: "agent",
      openQuestions: 0,
      run: null,
      pullRequest: null,
    });
  });

  it("GivenOpenAndAnsweredQuestions_WhenRead_ThenOnlyOpenOnesAreCounted", async () => {
    const t = await tracker.createTicket("ai", { title: "Asks" }, "andy");
    await tracker.askQuestion("ai", t.id, { text: "One?" }, "andy");
    await tracker.askQuestion("ai", t.id, { text: "Two?" }, "andy");
    const answered = await tracker.askQuestion("ai", t.id, { text: "Three?" }, "andy");
    await tracker.answerQuestion(answered.id, "yes", "ui", "andy");

    expect((await board.tickets("ai"))[0]?.summary.openQuestions).toBe(2);
  });

  it("GivenARunInFlightAndAFinishedOne_WhenRead_ThenTheCardShowsTheOneInFlight", async () => {
    const t = await tracker.createTicket("ai", { title: "Runs" }, "andy");
    const done = await newRun(t.id);
    await runs.update(done.id, { status: "failed", endedAt: NOW.toISOString() }, ["queued"]);
    const live = await newRun(t.id);
    await runs.update(live.id, { status: "running", startedAt: NOW.toISOString() }, ["queued"]);

    expect((await board.tickets("ai"))[0]?.summary.run).toEqual({
      id: live.id,
      step: "refine",
      status: "running",
      startedAt: NOW.toISOString(),
      createdAt: NOW.toISOString(),
      deadline: null,
      runnerWaitSince: null,
    });
  });

  it("GivenTwoLinkedPrs_WhenTheTicketIsInReview_ThenTheCardShowsTheLatest", async () => {
    const t = await tracker.createTicket("ai", { title: "PR" }, "andy");
    await tracker.updateTicket(
      "ai",
      t.id,
      { stage: { to: "ready_for_review", reason: null } },
      "andy",
    );
    const url = "https://github.com/a/b/pull/";
    await tracker.linkPullRequest(
      "ai",
      t.id,
      { number: 1, url: `${url}1`, state: "closed" },
      "system",
    );
    await tracker.linkPullRequest(
      "ai",
      t.id,
      { number: 2, url: `${url}2`, state: "open" },
      "system",
    );

    expect((await board.tickets("ai"))[0]?.summary.pullRequest).toEqual({
      number: 2,
      url: `${url}2`,
      state: "open",
    });
  });

  it("GivenALinkedPrOnABacklogTicket_WhenRead_ThenNoPullRequestIsShown", async () => {
    const t = await tracker.createTicket("ai", { title: "PR" }, "andy");
    await tracker.linkPullRequest(
      "ai",
      t.id,
      { number: 1, url: "https://github.com/a/b/pull/1", state: "open" },
      "system",
    );

    expect((await board.tickets("ai"))[0]?.summary.pullRequest).toBeNull();
  });

  it("GivenMoreCardsInFlightThanTheCap_WhenRead_ThenPullRequestReadsStopAtTheCap", async () => {
    for (let i = 0; i < MAX_PR_LOOKUPS + 2; i++) {
      const t = await tracker.createTicket("ai", { title: `T${i}` }, "andy");
      await tracker.updateTicket(
        "ai",
        t.id,
        { stage: { to: "in_progress", reason: null } },
        "andy",
      );
    }
    let reads = 0;
    const latest = tracker.getLatestPullRequest.bind(tracker);
    tracker.getLatestPullRequest = (p, t) => (reads++, latest(p, t));

    expect(await board.tickets("ai")).toHaveLength(MAX_PR_LOOKUPS + 2);
    expect(reads).toBe(MAX_PR_LOOKUPS);
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    await expect(board.tickets("nope")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("boardLanes (AI-296)", () => {
  const t = (key: string, stage: Stage, rank: string, archived = false) =>
    ({ id: key, key, stage, rank, archived }) as unknown as BoardTicket;
  const tickets = [
    t("AI-3", "ready", "0000000003"),
    t("AI-1", "ready", "0000000001"),
    t("AI-2", "backlog", "0000000002"),
    t("AI-4", "done", "0000000004", true),
    t("AI-5", "cancelled", "0000000005"),
  ];

  it("GivenTickets_WhenGrouped_ThenEveryLaneButCancelledInWorkflowOrderByRank", () => {
    const lanes = boardLanes(tickets);

    expect(lanes.map((l) => l.stage)).toEqual([
      "backlog",
      "ready",
      "in_progress",
      "ready_for_review",
      "verifying",
      "done",
    ]);
    expect(lanes[1]!.tickets.map((x) => x.key)).toEqual(["AI-1", "AI-3"]);
    expect(lanes[5]!.tickets).toEqual([]);
  });

  it("GivenAnUrgentReadyTicket_WhenGrouped_ThenReadyListsItFirstAndOtherLanesKeepRank", () => {
    const urgent = (key: string, stage: Stage, rank: string) =>
      ({ ...t(key, stage, rank), urgent: true }) as BoardTicket;
    const lanes = boardLanes([
      ...tickets,
      urgent("AI-9", "ready", "0000000009"),
      urgent("AI-8", "backlog", "0000000008"),
    ]);

    expect(lanes[1]!.tickets.map((x) => x.key)).toEqual(["AI-9", "AI-1", "AI-3"]);
    expect(lanes[0]!.tickets.map((x) => x.key)).toEqual(["AI-2", "AI-8"]);
  });

  it("GivenShowVerifyingOff_WhenGrouped_ThenNoVerifyingLane", () => {
    const lanes = boardLanes(tickets, { showVerifying: false });

    expect(lanes.map((l) => l.stage)).not.toContain("verifying");
  });

  it("GivenAProjectAndItsTickets_WhenAskedForTheVerifyingLane_ThenShownIfItDeploysOrHoldsOne", () => {
    expect(showsVerifyingLane({ deployKind: "cloud-run" }, [])).toBe(true);
    expect(showsVerifyingLane({ deployKind: "none" }, [{ stage: "done" }])).toBe(false);
    expect(showsVerifyingLane(undefined, [])).toBe(false);
    expect(showsVerifyingLane({ deployKind: "none" }, [{ stage: "verifying" }])).toBe(true);
  });

  it("GivenShowArchived_WhenGrouped_ThenArchivedTicketsAndTheCancelledLaneShow", () => {
    const lanes = boardLanes(tickets, { showArchived: true });

    expect(lanes.map((l) => l.stage)).toContain("cancelled");
    expect(lanes.find((l) => l.stage === "done")!.tickets.map((x) => x.key)).toEqual(["AI-4"]);
  });

  it("GivenAStage_WhenGrouped_ThenOnlyThatLane", () => {
    expect(boardLanes(tickets, { stage: "ready" }).map((l) => l.stage)).toEqual(["ready"]);
  });
});

describe("BoardReader cost (AI-456)", () => {
  const usage = {
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turns: 1,
    wallMs: 1000,
  };

  async function setup() {
    const tracker = new InMemoryWorkTracker(() => NOW);
    const raw = new InMemoryRunStore(() => NOW);
    const costs = new TicketCosts(new InMemoryTicketCostStore(() => NOW), raw, () => NOW);
    const runs = recordCostsOnRunEnd(raw, costs, () => NOW);
    await tracker.createProject({ name: "AI", key: "AI" });
    const finish = async (ticketId: string, provider: "claude-sub" | "claude-api", usd: number) => {
      const run = await runs.create({
        projectId: "ai",
        ticketId,
        step: "refine",
        route: { ...route, provider },
        tier: null,
      });
      await runs.update(
        run.id,
        { status: "succeeded", endedAt: NOW.toISOString(), costUsd: usd, usage },
        ["queued"],
      );
    };
    return { tracker, runs, costs, finish };
  }

  it("GivenFinishedAgentTasks_WhenRead_ThenTheCardCarriesItsStoredTotals", async () => {
    const { tracker, runs, costs, finish } = await setup();
    const costed = await tracker.createTicket("ai", { title: "Costed" }, "andy");
    const quiet = await tracker.createTicket("ai", { title: "Quiet" }, "andy");
    await finish(costed.id, "claude-sub", 1.5);
    await finish(costed.id, "claude-api", 0.25);

    const cards = await new BoardReader(tracker, runs, null, null, costs).tickets("ai");
    const of = (id: string) => cards.find((c) => c.id === id)!.summary;

    expect(of(costed.id).cost).toEqual({
      paidCostUsd: 0.25,
      subscriptionCostUsd: 1.5,
      tokensIn: 200,
      tokensOut: 20,
      completedRuns: 2,
      unknownRuns: 0,
    });
    expect(of(costed.id).costMissing).toBe(false);
    expect(of(quiet.id)).toMatchObject({ cost: null, costMissing: false });
  });

  it("GivenAnEpic_WhenRead_ThenItCarriesNoCostOfItsOwn", async () => {
    const { tracker, runs, costs } = await setup();
    await tracker.createTicket("ai", { title: "Epic", type: "epic" }, "andy");

    const [epic] = await new BoardReader(tracker, runs, null, null, costs).tickets("ai");

    expect(epic!.summary).not.toHaveProperty("cost");
  });

  it("GivenTheCostReadFails_WhenRead_ThenTheBoardStillLoadsAndSaysCostIsMissing", async () => {
    const { tracker, runs } = await setup();
    await tracker.createTicket("ai", { title: "Card" }, "andy");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const failing = { forTickets: () => Promise.reject(new Error("unavailable")) };

    const [card] = await new BoardReader(tracker, runs, null, null, failing).tickets("ai");

    expect(card!.summary).toMatchObject({ cost: null, costMissing: true });
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});
