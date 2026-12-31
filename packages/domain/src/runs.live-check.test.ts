import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import {
  LiveCheckUnanswered,
  MAX_LIVE_CHECK_RUNS_PER_TICKET,
  type LiveCheckFound,
} from "./live-check";
import { LIVE_CHECK_BUG_PREFIX, applyLiveCheck } from "./live-check-verdict";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor } from "./test-executor";
import { TicketService } from "./tickets";

/** AI-1468 (ADR-0733): a live check ticket runs a read-only task, and its finding moves it. */
const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const LINE = '"commits": ["abc1234"]';
const PR_URL = "https://github.com/albernhagen/andy-intelligence/pull/7";
const LIVE = { reads: [{ kind: "ticket" as const, project: "AI", id: "AI-1" }] };
const input: NewTicket = {
  type: "chore",
  title: "Check the fix's commit reached the PR",
  body: "The fix task said it pushed.",
  acceptanceCriteria: ["The commit is on the PR", "The PR has one commit"],
  size: "S",
  sizeReason: "one read",
};

describe("live check tasks", () => {
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let dispatcher: BuildDispatcher;
  let service: TicketService;
  let projectId: string;
  let evidence: LiveCheckFound;
  let ms: number;
  const now = () => new Date((ms += 1000));

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-12-31T08:00:00Z");
    tracker = new InMemoryWorkTracker(now);
    store = new InMemoryRunStore(now);
    host = new InMemoryCodeHost([REPO]);
    runs = new RunService(tracker, store, new WorkflowExecutor(host), now, null, async (p) => {
      await dispatcher.next(p);
    });
    service = new TicketService(tracker, runs, (p) => dispatcher.next(p), now);
    evidence = { items: [{ source: "AI PR #7", link: PR_URL, text: LINE }], gaps: [] };
    runs.setLiveChecks({ reader: { read: async () => evidence }, tickets: service });
    dispatcher = new BuildDispatcher(tracker, store, runs, now);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      autoBuild: true,
      buildEnabled: true,
      runsAtOnce: 2,
      defaultWorker: "agent",
      autoBuildMaxSize: "S",
    });
  });

  const liveTicket = async (over: Partial<NewTicket> = {}): Promise<Ticket> => {
    const made = await tracker.createTicket(projectId, { ...input, ...over }, "andy");
    return tracker.updateTicket(
      projectId,
      made.id,
      { fields: { liveCheck: LIVE }, stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
  };
  const get = async (id: string) => (await tracker.getTicket(projectId, id))!;
  const comments = async (id: string) =>
    (await tracker.listEvents(projectId, id))
      .filter((e) => e.kind === "comment")
      .map((e) => e.body);
  const report = async (run: Run, results: string[], over: Partial<RunResult> = {}) =>
    runs.report(run.id, (await store.get(run.id))!.executor!, {
      status: "succeeded",
      summary: "ignored",
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      output: {
        summary: "I read the PR.",
        criteria: results.map((result, i) => ({
          n: i + 1,
          result,
          source: result === "unclear" ? null : "E1",
          quote: result === "unclear" ? null : LINE,
          missing: result === "unclear" ? "the fix task's log" : null,
        })),
        blockers: [],
      },
      ...over,
    });

  it("GivenAReadyLiveCheck_WhenDispatched_ThenAReadOnlyTaskStartsAndNoBuildDoes", async () => {
    // L is above the auto-build size and its files are denied: both are about builds.
    const ticket = await liveTicket({ size: "L", touches: [".github/workflows/ci.yml"] });

    const run = (await dispatcher.next(projectId))!;

    expect(run).toMatchObject({ step: "live-check", ticketId: ticket.id, maxTurns: 30 });
    expect(run.prompt).toContain("abc1234");
    expect((await get(ticket.id)).stage).toBe("in_progress");
    const context = await runs.context(run.id, (await store.get(run.id))!.executor!);
    // Nothing that lets it edit, push or reach a host.
    expect(context).toMatchObject({ step: "live-check", branch: null, sync: null, verify: null });
    expect(context.checks).toBeUndefined();
  });

  it("GivenABuildOnTheSameFiles_WhenDispatched_ThenTheLiveCheckStartsBesideIt", async () => {
    await liveTicket();
    const build = await tracker.createTicket(projectId, { ...input, title: "Build" }, "andy");
    await tracker.updateTicket(
      projectId,
      build.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    await dispatcher.next(projectId);
    const steps = (await store.listActive(projectId)).map((r) => r.step).sort();
    expect(steps).toEqual(["build", "live-check"]);
  });

  it("GivenEveryCriterionProved_WhenReported_ThenTheTicketIsDoneWithTheFindingAndItsLink", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;

    await report(run, ["proved", "proved"]);

    expect((await get(ticket.id)).stage).toBe("done");
    const said = (await comments(ticket.id)).join("\n");
    expect(said).toContain(`[AI PR #7](${PR_URL})`);
    expect(said).toContain("abc1234");
    expect((await store.get(run.id))!.status).toBe("succeeded");
  });

  it("GivenTwoWrongCriteria_WhenReported_ThenOneLinkedBugIsFiledAndBlocksTheTicket", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;

    await report(run, ["wrong", "wrong"]);
    await report(run, ["wrong", "wrong"]); // a replayed report

    const bugs = (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
    expect(bugs).toHaveLength(1);
    expect(bugs[0]).toMatchObject({ sourceTicketId: ticket.id, stage: "backlog" });
    expect(bugs[0]!.title.startsWith(LIVE_CHECK_BUG_PREFIX)).toBe(true);
    expect(bugs[0]!.acceptanceCriteria).toEqual(input.acceptanceCriteria);
    const after = await get(ticket.id);
    expect(after).toMatchObject({
      stage: "ready",
      blockedBy: [bugs[0]!.key],
      needsAttention: false,
    });
    // Blocked, so it doesn't run again until the bug is Done.
    expect(await store.listActive(projectId)).toHaveLength(0);
  });

  it("GivenACrashAfterTheBugWasFiled_WhenTheResultIsAppliedAgain_ThenTheSameBugIsReused", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;
    const output = {
      summary: "Wrong.",
      criteria: [1, 2].map((n) => ({
        n,
        result: "wrong",
        source: "E1",
        quote: LINE,
        missing: null,
      })),
    };
    await applyLiveCheck(tracker, service, run, output);
    await applyLiveCheck(tracker, service, run, output);
    const bugs = (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
    expect(bugs).toHaveLength(1);
    expect((await get(ticket.id)).blockedBy).toEqual([bugs[0]!.key]);
  });

  it("GivenACriterionTheEvidenceDoesNotSettle_WhenReported_ThenItSaysWhatIsMissing", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;

    await report(run, ["proved", "unclear"]);

    const after = await get(ticket.id);
    expect(after).toMatchObject({ stage: "backlog", upNextRank: null, needsAttention: false });
    expect(after.sentBackReason).toContain("the fix task's log");
    expect(after.liveCheck).toEqual(LIVE);
    expect((await comments(ticket.id)).join("\n")).toContain("not enough evidence");
    expect(await store.listActive(projectId)).toHaveLength(0);
  });

  it("GivenCriteriaEditedWhileItRan_WhenReportedProved_ThenTheTicketIsNotDone", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { fields: { acceptanceCriteria: ["Something else"] } },
      "andy",
    );
    await report(run, ["proved", "proved"]);
    expect((await get(ticket.id)).stage).toBe("backlog");
  });

  it("GivenATicketCancelledWhileItRan_WhenReported_ThenItStaysCancelled", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "cancelled", forced: true, reason: null } },
      "andy",
    );
    await report(run, ["wrong", "wrong"]);
    expect((await get(ticket.id)).stage).toBe("cancelled");
    expect((await tracker.listTickets(projectId)).filter((t) => t.type === "bug")).toEqual([]);
  });

  it("GivenNothingCouldBeRead_WhenDispatched_ThenNoTaskRunsAndTheNextTicketStarts", async () => {
    const ticket = await liveTicket();
    evidence = { items: [], gaps: [{ text: "AI PR #99: not found" }] };
    const build = await tracker.createTicket(projectId, { ...input, title: "Build" }, "andy");
    await tracker.updateTicket(
      projectId,
      build.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );

    const run = await dispatcher.next(projectId);

    expect(run).toMatchObject({ step: "build", ticketId: build.id });
    expect((await get(ticket.id)).sentBackReason).toContain("AI PR #99: not found");
    expect((await get(ticket.id)).stage).toBe("backlog");
    expect(await store.listForTicket(projectId, ticket.id)).toEqual([]);
  });

  it("GivenAndyStartsOneWithNothingToRead_WhenAsked_ThenHeIsToldWhy", async () => {
    const ticket = await liveTicket();
    evidence = { items: [], gaps: [] };
    await expect(runs.request(projectId, ticket.id, "build", "andy")).rejects.toBeInstanceOf(
      LiveCheckUnanswered,
    );
  });

  it("GivenBuildsAreOff_WhenAndyStartsALiveCheck_ThenItRuns", async () => {
    const ticket = await liveTicket();
    await tracker.updateProject(projectId, { buildEnabled: false });
    const run = await runs.request(projectId, ticket.id, "build", "andy");
    expect(run.step).toBe("live-check");
  });

  it("GivenAFailedTask_WhenReported_ThenItRetriesOnceThenFlagsTheTicket", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;
    await report(run, [], { status: "failed", summary: "ran out of turns", output: undefined });
    const [retry] = await store.listActive(projectId);
    expect(retry).toMatchObject({ step: "live-check", attempt: 2, retryOf: run.id });
    await report(retry!, [], { status: "failed", summary: "ran out of turns", output: undefined });
    expect(await get(ticket.id)).toMatchObject({ needsAttention: true, stage: "in_progress" });
  });

  it("GivenAResultThatSkipsACriterion_WhenReported_ThenTheRunFailsAndTheTicketIsNotDone", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;
    await report(run, ["proved"]);
    expect((await store.get(run.id))!.status).toBe("failed");
    expect(await get(ticket.id)).toMatchObject({ needsAttention: true, stage: "in_progress" });
  });

  it("GivenDispatchKeepsFailing_WhenTriedAgain_ThenTheTicketIsFlaggedNotRetriedForever", async () => {
    const ticket = await liveTicket();
    host.failDispatch = new Error("502");
    await dispatcher.next(projectId);
    expect((await get(ticket.id)).needsAttention).toBe(false);
    await dispatcher.next(projectId);
    expect((await get(ticket.id)).needsYouReason).toMatchObject({ cause: "start_failed" });
  });

  it("GivenItRanToItsCap_WhenDispatched_ThenAndyIsAskedAndHisOwnStartStillRuns", async () => {
    const ticket = await liveTicket();
    for (let i = 0; i < MAX_LIVE_CHECK_RUNS_PER_TICKET; i += 1) {
      const run = await runs.start(projectId, ticket.id, "build");
      await report(run, ["proved", "unclear"]);
      await tracker.updateTicket(
        projectId,
        ticket.id,
        { stage: { to: "ready", forced: true, reason: null } },
        "andy",
      );
    }
    expect(await dispatcher.next(projectId)).toBeNull();
    expect((await get(ticket.id)).needsYouReason).toMatchObject({ cause: "build_cap" });
    const again = await runs.request(projectId, ticket.id, "build", "andy");
    expect(again.step).toBe("live-check");
  });
});
