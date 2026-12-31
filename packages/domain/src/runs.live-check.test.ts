import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type NewTicket,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { GitHubLimited, GitHubUnanswered } from "./errors";
import {
  GITHUB_WAIT_NOTE,
  LiveCheckUnanswered,
  MAX_GITHUB_WAIT_MS,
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
  let unreadable: Error | null;
  let queue: InMemoryWatchdogQueue;
  let ms: number;
  const now = () => new Date((ms += 1000));

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-12-31T08:00:00Z");
    tracker = new InMemoryWorkTracker(now);
    store = new InMemoryRunStore(now);
    host = new InMemoryCodeHost([REPO]);
    queue = new InMemoryWatchdogQueue();
    unreadable = null;
    runs = new RunService(tracker, store, new WorkflowExecutor(host), now, queue, async (p) => {
      await dispatcher.next(p);
    });
    service = new TicketService(tracker, runs, (p) => dispatcher.next(p), now);
    evidence = { items: [{ source: "AI PR #7", link: PR_URL, text: LINE }], gaps: [] };
    const read = async () => {
      if (unreadable) throw unreadable;
      return evidence;
    };
    runs.setLiveChecks({ reader: { read }, tickets: service });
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
    await applyLiveCheck(tracker, service, run, output, now());
    await applyLiveCheck(tracker, service, run, output, now());
    const bugs = (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
    expect(bugs).toHaveLength(1);
    expect((await get(ticket.id)).blockedBy).toEqual([bugs[0]!.key]);
  });

  describe("GivenTheBugItFiledIsClosed", () => {
    const wrongTwice = async (closedAs: "done" | "cancelled") => {
      const ticket = await liveTicket();
      await report((await dispatcher.next(projectId))!, ["wrong", "wrong"]);
      const [bug] = (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
      await tracker.updateTicket(
        projectId,
        bug!.id,
        { stage: { to: closedAs, forced: true, reason: null } },
        "andy",
      );
      const again = (await dispatcher.next(projectId))!;
      expect(again).toMatchObject({ step: "live-check", ticketId: ticket.id });
      await report(again, ["wrong", "wrong"]);
      const bugs = (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
      return { after: await get(ticket.id), bugs, said: (await comments(ticket.id)).join("\n") };
    };

    it.each(["done", "cancelled"] as const)(
      "WhenItIsWrongAgainAfterTheBugWas %s_ThenNoSecondBugIsFiledAndRefineLooksForNewerEvidence",
      async (closedAs) => {
        await tracker.updateProject(projectId, { autoRefine: true });
        const { after, bugs, said } = await wrongTwice(closedAs);
        expect(bugs).toHaveLength(1);
        expect(after).toMatchObject({ stage: "backlog", needsAttention: false });
        expect(after.upNextRank).not.toBeNull();
        expect(after.sentBackReason).toContain(bugs[0]!.key);
        expect(said).toContain("wrong again");
      },
    );

    it("WhenAnotherCriterionIsWrongNow_ThenItGetsItsOwnBugAndTheTicketWaitsForIt", async () => {
      const ticket = await liveTicket();
      await report((await dispatcher.next(projectId))!, ["wrong", "proved"]);
      const bugs = async () =>
        (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
      const [first] = await bugs();
      const done = { stage: { to: "done" as const, forced: true, reason: null } };
      await tracker.updateTicket(projectId, first!.id, done, "andy");
      const again = (await dispatcher.next(projectId))!;
      // The first is wrong again too: only the new one gets a bug.
      await report(again, ["wrong", "wrong"]);
      await report(again, ["wrong", "wrong"]); // a replayed report

      const second = (await bugs()).filter((b) => b.id !== first!.id);
      expect(second.map((b) => b.acceptanceCriteria)).toEqual([["The PR has one commit"]]);
      const after = await get(ticket.id);
      expect(after).toMatchObject({ stage: "ready", needsAttention: false });
      expect(after.blockedBy).toContain(second[0]!.key);
    });

    it("WhenTheBugsCriteriaWereRewritten_ThenItsTextStillShowsWhatItWasFiledFor", async () => {
      const ticket = await liveTicket();
      const run = (await dispatcher.next(projectId))!;
      const wrong = (n: number) => ({
        n,
        result: "wrong",
        source: "E1",
        quote: LINE,
        missing: null,
      });
      const output = { summary: "Wrong.", criteria: [wrong(1), wrong(2)] };
      await applyLiveCheck(tracker, service, run, output, now());
      const bugs = async () =>
        (await tracker.listTickets(projectId)).filter((t) => t.type === "bug");
      const rewritten = { fields: { acceptanceCriteria: ["WHEN it pushes, it SHALL land"] } };
      await tracker.updateTicket(projectId, (await bugs())[0]!.id, rewritten, "andy");
      await applyLiveCheck(tracker, service, run, output, now());
      expect(await bugs()).toHaveLength(1);
      expect((await get(ticket.id)).blockedBy).toEqual([(await bugs())[0]!.key]);
    });

    it("WhenAutoRefineIsOff_ThenAndyIsAsked", async () => {
      await tracker.updateProject(projectId, { autoRefine: false });
      const { after, bugs } = await wrongTwice("done");
      expect(bugs).toHaveLength(1);
      expect(after).toMatchObject({ needsAttention: true, needsYouReason: { cause: "not_ready" } });
    });
  });

  describe("GivenGitHubCannotAnswerForNow", () => {
    const UNTIL = new Date("2026-12-31T09:00:00Z");
    const waits = async (ticket: Ticket) => {
      expect(await store.listForTicket(projectId, ticket.id)).toEqual([]);
      expect(await get(ticket.id)).toMatchObject({ stage: "ready", needsAttention: false });
      expect([...queue.queued.values()]).toContainEqual(
        expect.objectContaining({ kind: "github_limit" }),
      );
    };

    it("WhenDispatched_ThenTheTicketStaysReadyAndTheNextOneStarts", async () => {
      const ticket = await liveTicket();
      unreadable = new GitHubUnanswered(UNTIL);
      const build = await tracker.createTicket(projectId, { ...input, title: "Build" }, "andy");
      await tracker.updateTicket(
        projectId,
        build.id,
        { stage: { to: "ready", forced: true, reason: null } },
        "andy",
      );
      expect(await dispatcher.next(projectId)).toMatchObject({ step: "build", ticketId: build.id });
      await waits(ticket);
    });

    it.each([
      ["an outage", Object.assign(new Error("HTTP 503"), { status: 503 }), "GitHub didn't answer"],
      ["its limit", new GitHubLimited(UNTIL), "GitHub's API limit is used up"],
    ])("WhenAndyStartsItDuring %s_ThenItQueuesAndRunsOnceGitHubAnswers", async (_, err, words) => {
      const ticket = await liveTicket();
      unreadable = err;
      const { queued } = await runs.requestOrQueue(projectId, ticket.id, "build", "andy");
      expect(queued?.message).toContain(words);
      await waits(ticket);
      expect(await runs.startQueued(projectId)).toBeNull();
      expect((await get(ticket.id)).queuedStep).toBe("build");
      unreadable = null;
      expect(await runs.startQueued(projectId)).toMatchObject({ step: "live-check" });
    });

    const RETRY_MS = 5 * 60_000;
    const notes = async (id: string) =>
      (await comments(id)).filter((c) => c === GITHUB_WAIT_NOTE).length;
    /** Starts it every 5 minutes for `forMs`, as the retries do. */
    const retryFor = async (forMs: number) => {
      const until = ms + forMs;
      while (ms < until) {
        ms += RETRY_MS;
        await dispatcher.next(projectId);
      }
    };

    it("WhenItKeepsFailing_ThenTheTicketSaysItWaitsHourlyAndGoesBackAfterSixHours", async () => {
      const ticket = await liveTicket();
      unreadable = Object.assign(new Error("HTTP 502"), { status: 502 });
      await dispatcher.next(projectId);
      await retryFor(RETRY_MS * 6);
      expect(await notes(ticket.id)).toBe(1);
      await retryFor(MAX_GITHUB_WAIT_MS - RETRY_MS * 9);
      await waits(ticket);
      expect(await notes(ticket.id)).toBeLessThanOrEqual(6);

      await retryFor(RETRY_MS * 4);
      const after = await get(ticket.id);
      expect(after).toMatchObject({ stage: "backlog", needsAttention: false });
      expect(after.sentBackReason).toContain("GitHub kept failing for 6 hours");
      expect(await store.listForTicket(projectId, ticket.id)).toEqual([]);

      // Moved back to Ready, it waits anew: the old note doesn't count.
      const ready = { stage: { to: "ready" as const, forced: true, reason: null } };
      await tracker.updateTicket(projectId, ticket.id, ready, "andy");
      await dispatcher.next(projectId);
      expect((await get(ticket.id)).stage).toBe("ready");
    });

    it("WhenTwoReadsFailHoursApartWithNoneBetween_ThenTheTicketStaysReadyAndANewWaitBegins", async () => {
      const ticket = await liveTicket();
      unreadable = Object.assign(new Error("HTTP 502"), { status: 502 });
      await dispatcher.next(projectId);
      // Paused, say: no read is tried for 7 hours.
      ms += MAX_GITHUB_WAIT_MS + 60 * 60_000;
      await dispatcher.next(projectId);
      await waits(ticket);
      expect(await notes(ticket.id)).toBe(2);

      // The six hours count from the second failure, and end the wait all the same.
      await retryFor(MAX_GITHUB_WAIT_MS / 2);
      await waits(ticket);
      await retryFor(MAX_GITHUB_WAIT_MS / 2 + RETRY_MS);
      expect((await get(ticket.id)).stage).toBe("backlog");
    });

    it("WhenAFailedTaskIsRetried_ThenTheRetryWaitsAndNothingIsFlagged", async () => {
      const ticket = await liveTicket();
      const run = (await dispatcher.next(projectId))!;
      unreadable = new GitHubUnanswered(UNTIL);
      await report(run, [], { status: "failed", summary: "ran out of turns", output: undefined });
      expect(await get(ticket.id)).toMatchObject({ queuedStep: "build", needsAttention: false });
    });

    it("WhenTheLimitRunsOutUnderTheReads_ThenTheStartWaitsInsteadOfJudgingWithoutThem", async () => {
      const ticket = await liveTicket();
      let reads = 0;
      runs.setGitHubLimit(() => (reads > 0 ? UNTIL : null));
      const reader = { read: async () => ((reads += 1), { items: [], gaps: [] }) };
      runs.setLiveChecks({ reader, tickets: service });
      await expect(runs.start(projectId, ticket.id, "build")).rejects.toBeInstanceOf(GitHubLimited);
      expect((await get(ticket.id)).stage).toBe("ready");
    });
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

  it.each([["proved"], ["wrong"]])(
    "GivenItWasMadeABuildWhileItRan_WhenReported%s_ThenItWaitsToBeBuiltAndNothingElseChanges",
    async (result) => {
      const ticket = await liveTicket();
      const run = (await dispatcher.next(projectId))!;
      await tracker.updateTicket(projectId, ticket.id, { fields: { liveCheck: null } }, "andy");
      await tracker.updateProject(projectId, { autoBuild: false });
      await report(run, [result, result]);
      expect(await get(ticket.id)).toMatchObject({ stage: "ready", blockedBy: [] });
      expect((await comments(ticket.id)).at(-1)).toContain("made a build while it ran");
      expect((await tracker.listTickets(projectId)).filter((t) => t.type === "bug")).toEqual([]);
    },
  );

  it("GivenItsWorkflowRunIsCancelledByHand_WhenReported_ThenTheTicketGoesToIdeasUnflagged", async () => {
    const ticket = await liveTicket();
    const run = (await dispatcher.next(projectId))!;
    await report(run, [], { status: "cancelled", summary: "cancelled" });
    expect(await store.listForTicket(projectId, ticket.id)).toHaveLength(1);
    expect(await get(ticket.id)).toMatchObject({
      stage: "backlog",
      upNextRank: null,
      needsAttention: false,
      sentBackReason: expect.stringContaining("live check was cancelled by hand"),
    });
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
