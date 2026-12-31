import {
  InMemoryFileLeaseStore,
  InMemoryRunStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  DEFAULT_ROUTING,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  type AgentJob,
  type Executor,
  type Run,
  type RunHandle,
  type RunReport,
  type RunRequest,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BoardReader } from "./board";
import { FileLeases } from "./file-leases";
import { needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { RunService } from "./runs";
import { SpendGate } from "./spend-gate";
import { runLabel } from "./status-line";
import { RUNNER_WAIT_MAX_MS, runnerWaitAction } from "./watchdog";

const REPO = "albernhagen/medi";
const REF = "albernhagen/andy-intelligence/.github/workflows/claude-executor.yml@refs/heads/main";
const START = Date.parse("2026-12-31T14:04:50.000Z");
const MIN = 60_000;

/** GitHub as the executor sees it: each dispatch is a new run whose agent job a test sets. */
class QueuedExecutor implements Executor {
  readonly jobs = new Map<string, AgentJob>();
  readonly cancelled: string[] = [];
  readonly requests: RunRequest[] = [];
  /** Runs before each cancel: what GitHub or our store does meanwhile. */
  beforeCancel: (externalId: string) => Promise<void> = async () => {};
  failStart: Error | null = null;

  async start(req: RunRequest): Promise<RunHandle> {
    if (this.failStart) throw this.failStart;
    this.requests.push(req);
    const externalId = String(this.requests.length);
    this.jobs.set(externalId, { state: "pending", queuedSince: null });
    const executor = { repo: req.projectRef, ref: REF, externalId };
    return { runId: req.runId, externalId, url: `https://github.com/x/${externalId}`, executor };
  }
  async status(): Promise<RunReport> {
    throw new Error("not read here");
  }
  async agentJob(handle: RunHandle): Promise<AgentJob> {
    return this.jobs.get(handle.externalId)!;
  }
  async cancel(handle: RunHandle): Promise<void> {
    await this.beforeCancel(handle.externalId);
    this.cancelled.push(handle.externalId);
  }
}

describe("runnerWaitAction", () => {
  const since = new Date(START).toISOString();
  const run = { runnerWaitSince: since, runnerRestart: null };
  const after = (ms: number) => new Date(START + ms);

  it("GivenAJobQueuedForExactlyTenMinutes_WhenDecided_ThenItWaits_AndPastThatItRestarts", () => {
    const job = { state: "queued" as const, queuedSince: since };
    expect(runnerWaitAction(run, job, after(RUNNER_WAIT_MAX_MS))).toBe("wait");
    expect(runnerWaitAction(run, job, after(RUNNER_WAIT_MAX_MS + 1))).toBe("restart");
  });

  it("GivenAStartedOrHeldJob_WhenDecidedHoursLater_ThenItIsNeverRestarted", () => {
    const at = after(3 * 60 * MIN);
    expect(runnerWaitAction(run, { state: "started", queuedSince: null }, at)).toBe("started");
    expect(runnerWaitAction(run, { state: "pending", queuedSince: null }, at)).toBe("wait");
  });
});

describe("An agent job GitHub never gives a runner (AI-1495)", () => {
  let ms: number;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let queue: InMemoryWatchdogQueue;
  let github: QueuedExecutor;
  let service: RunService;
  let leases: FileLeases;
  let projectId: string;
  let ticketId: string;
  const now = () => new Date(ms);

  const runOf = async (id: string): Promise<Run> => (await runs.get(id))!;
  const ticket = async () => (await tracker.getTicket(projectId, ticketId))!;
  const comments = async () =>
    (await tracker.listEvents(projectId, ticketId)).flatMap((e) => e.body ?? []);
  const reported = {
    status: "cancelled" as const,
    summary: "The workflow run was cancelled in GitHub Actions.",
    tokensIn: null,
    tokensOut: null,
    costUsd: null,
  };

  /** Moves the clock a minute at a time, delivering each runner check that comes due. */
  const pass = async (minutes: number): Promise<string[]> => {
    const outcomes: string[] = [];
    for (let i = 0; i < minutes; i++) {
      ms += MIN;
      for (const check of queue.takeDue(now())) {
        if (check.kind === "runner") outcomes.push(await service.checkRunner(check.runId));
      }
    }
    return outcomes;
  };

  /** A build whose context job ran and whose agent job is queued: MEDI-739. */
  const queuedBuild = async () => {
    const run = await service.start(projectId, ticketId, "build");
    ms += 1000;
    await service.context(run.id, (await runOf(run.id)).executor!);
    ms += 2000;
    github.jobs.set("1", { state: "queued", queuedSince: now().toISOString() });
    return run;
  };
  const stick = (id: string) => github.jobs.set(id, { state: "queued", queuedSince: null });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = START;
    tracker = new InMemoryWorkTracker(now);
    runs = new InMemoryRunStore(now);
    queue = new InMemoryWatchdogQueue();
    github = new QueuedExecutor();
    service = new RunService(tracker, runs, github, now, queue);
    leases = new FileLeases(new InMemoryFileLeaseStore(), now);
    service.setFileLeases(leases);
    projectId = (await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true });
    const created = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Forecast page",
        body: "The band names are squeezed into a strip.",
        acceptanceCriteria: ["WHEN Andy opens the page THE SYSTEM SHALL show the band names"],
        size: "S",
        sizeReason: "one screen",
        touches: ["areas/Forecast/**"],
      },
      "andy",
    );
    ticketId = created.id;
    await tracker.updateTicket(
      projectId,
      ticketId,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  });

  it("GivenAnAgentJobQueuedOverTenMinutes_WhenChecked_ThenItsRunIsCancelledAndTheTaskStartsAgain", async () => {
    const run = await queuedBuild();
    const before = await runOf(run.id);
    expect(await pass(10)).toEqual(Array(10).fill("waiting"));
    expect(github.cancelled).toEqual([]);
    expect(await pass(1)).toEqual(["restarted"]);
    expect(github.cancelled).toEqual(["1"]);
    expect(github.requests.map((r) => r.runId)).toEqual([run.id, run.id]);
    const again = await runOf(run.id);
    expect(again).toMatchObject({
      status: "queued",
      // Not a failed attempt: the same task, its first try, with nothing recorded against it.
      attempt: 1,
      retryOf: null,
      failure: null,
      error: null,
      endedAt: null,
      startedAt: null,
      executor: { externalId: "2" },
      links: { executorRun: "https://github.com/x/2" },
    });
    expect(await runs.listForTicket(projectId, ticketId)).toHaveLength(1);
    expect((await ticket()).needsAttention).toBe(false);
    expect((await ticket()).stage).toBe("in_progress");
    expect(await leases.held(projectId)).toHaveLength(1);
    expect((await comments()).at(-1)).toContain(
      "Started the build task again: GitHub kept its job",
    );
    // The full time cap again, with its own deadline check.
    const cap = Date.parse(before.deadline!) - Date.parse(before.createdAt!);
    expect(Date.parse(again.deadline!)).toBe(ms + cap);
    expect([...queue.queued.values()]).toContainEqual({
      kind: "run_deadline",
      runId: run.id,
      at: again.deadline,
    });
  });

  it("GivenTheSecondJobIsStuckToo_WhenOverTenMinutes_ThenNeedsYouSaysGitHubIsNotStartingIt", async () => {
    const run = await queuedBuild();
    await pass(11);
    stick("2");
    const outcomes = await pass(11);
    expect(outcomes.at(-1)).toBe("flagged");
    expect(github.cancelled).toEqual(["1", "2"]);
    expect(github.requests).toHaveLength(2);
    expect(await runs.listActive(projectId)).toEqual([]);
    expect(await runOf(run.id)).toMatchObject({
      status: "failed",
      failure: { cause: "not_started", platform: false },
    });
    const flagged = await ticket();
    expect(flagged.needsAttention).toBe(true);
    const advice = needsYouAdvice(flagged)!;
    expect(advice.headline).toBe("GitHub is not starting the build task's job");
    expect(advice.reason).toContain("GitHub is not starting the job");
    expect(needsYouAction(advice, null)).toMatchObject({ kind: "start", step: "build" });
    expect((await comments()).at(-1)).toMatch(/^Needs you: The build task never started\. GitHub/);
    // The second job's backup check finds the task over.
    expect(await pass(5)).toEqual(["settled"]);
  });

  it("GivenTheAgentJobStarted_WhenHoursPass_ThenItIsNeverCancelledAndTheChecksEnd", async () => {
    const run = await queuedBuild();
    await pass(9);
    github.jobs.set("1", { state: "started", queuedSince: null });
    expect(await pass(1)).toEqual(["started"]);
    // Only the backup check queued at dispatch comes, and does nothing.
    expect(await pass(60)).toEqual(["settled"]);
    expect(github.cancelled).toEqual([]);
    expect(await runOf(run.id)).toMatchObject({ status: "running", runnerWaitSince: null });
  });

  it("GivenTheSecondJobStarts_WhenItsFirstDeadlineCheckArrives_ThenItKeepsRunning", async () => {
    const run = await queuedBuild();
    const first = (await runOf(run.id)).deadline!;
    await pass(11);
    github.jobs.set("2", { state: "started", queuedSince: null });
    await service.context(run.id, (await runOf(run.id)).executor!);
    await pass(1);
    ms = Date.parse(first);
    expect(await service.checkDeadline(run.id)).toBe("settled");
    expect((await runOf(run.id)).status).toBe("running");
  });

  it("GivenTheGivenUpJobReportsCancelled_WhenItArrives_ThenTheTaskGoesOn", async () => {
    const run = await queuedBuild();
    const caller = (await runOf(run.id)).executor!;
    // The report may even arrive before the cancel call returns.
    github.beforeCancel = async () => {
      expect(await service.report(run.id, caller, reported)).toBe("duplicate");
    };
    await pass(11);
    expect(github.cancelled).toEqual(["1"]);
    expect(await service.report(run.id, caller, reported)).toBe("duplicate");
    expect((await runOf(run.id)).status).toBe("queued");
    expect((await ticket()).stage).toBe("in_progress");
    await expect(service.context(run.id, caller)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("GivenACheckDeliveredTwice_WhenTheSecondArrives_ThenTheTaskStartsAgainOnce", async () => {
    const run = await queuedBuild();
    await pass(10);
    ms += MIN;
    const outcomes = await Promise.all([service.checkRunner(run.id), service.checkRunner(run.id)]);
    expect(outcomes.filter((o) => o === "restarted")).toHaveLength(1);
    expect(github.requests).toHaveLength(2);
  });

  it("GivenGitHubRefusesTheCancel_WhenCheckedAgain_ThenItCancelsBeforeItStartsASecondJob", async () => {
    const run = await queuedBuild();
    let down = true;
    github.beforeCancel = async () => {
      if (down) throw new Error("GitHub answered 502");
    };
    expect((await pass(11)).at(-1)).toBe("waiting");
    expect(github.requests).toHaveLength(1);
    down = false;
    expect(await pass(1)).toEqual(["restarted"]);
    expect(github.cancelled).toEqual(["1"]);
    expect((await runOf(run.id)).executor?.externalId).toBe("2");
  });

  it("GivenGitHubRefusesTheSecondStart_WhenRestarted_ThenAFailedStartsRulesApply", async () => {
    const run = await queuedBuild();
    github.failStart = new Error("GitHub answered 502");
    expect((await pass(11)).at(-1)).toBe("failed");
    expect((await runOf(run.id)).status).toBe("failed");
    expect((await ticket()).needsAttention).toBe(true);
  });

  it("GivenTheTicketIsCancelledDuringTheRestart_WhenItEnds_ThenNothingStarts", async () => {
    const run = await queuedBuild();
    github.beforeCancel = async () => {
      github.beforeCancel = async () => {};
      await service.cancelForTicket(projectId, ticketId);
    };
    expect((await pass(11)).at(-1)).toBe("settled");
    expect((await runOf(run.id)).status).toBe("cancelled");
    // The stuck job by the ticket's cancel and by the restart, then the one just dispatched.
    expect(github.cancelled).toEqual(["1", "1", "2"]);
    expect((await ticket()).needsAttention).toBe(false);
  });

  it("GivenTheStuckJobCantBeCancelled_WhenItsTicketIsCancelled_ThenItFailsUntilTheJobIsStopped", async () => {
    const run = await queuedBuild();
    let down = true;
    github.beforeCancel = async () => {
      if (down) throw new Error("GitHub answered 500");
    };
    expect((await pass(11)).at(-1)).toBe("waiting");
    expect((await runOf(run.id)).executor).toBeNull();
    await expect(service.cancelForTicket(projectId, ticketId)).rejects.toMatchObject({
      code: "cancel_failed",
    });
    expect((await runOf(run.id)).status).toBe("queued");
    down = false;
    expect(await service.cancelForTicket(projectId, ticketId)).toHaveLength(1);
    expect(github.cancelled).toEqual(["1"]);
    expect((await runOf(run.id)).status).toBe("cancelled");
    expect(github.requests).toHaveLength(1);
  });

  it("GivenTheStuckJobCantBeCancelled_WhenTheDeadlinePasses_ThenTheDeadlineCheckStopsIt", async () => {
    const run = await queuedBuild();
    let down = true;
    github.beforeCancel = async () => {
      if (down) throw new Error("GitHub answered 500");
    };
    await pass(11);
    ms = Date.parse((await runOf(run.id)).deadline!);
    expect(github.cancelled).toEqual([]);
    down = false;
    expect(await service.checkDeadline(run.id)).toBe("retried");
    expect(github.cancelled).toEqual(["1"]);
    expect(await runOf(run.id)).toMatchObject({
      status: "cancelled",
      error: "the agent task passed its deadline",
    });
  });

  it("GivenAPaidTaskWhoseFirstJobIsStuckTwice_WhenGivenUp_ThenItsReservationIsReleased", async () => {
    const route = {
      harness: "claude-code",
      provider: "claude-api",
      model: "claude-sonnet-5-5",
    } as const;
    const { providers, tiers, groups, sizeTiers } = structuredClone(DEFAULT_ROUTING);
    providers["claude-api"].enabled = true;
    const routing = new InMemoryRoutingConfigStore(now);
    const paid = Object.fromEntries(Object.keys(tiers).map((k) => [k, [route]])) as typeof tiers;
    await routing.put(
      { scope: "global", projectId: null, providers, tiers: paid, groups, sizeTiers },
      null,
    );
    const ledger = new InMemorySpendLedger();
    const prices = async () => ({ priceInPerMTokUsd: 1, priceOutPerMTokUsd: 2 });
    const gate = new SpendGate(ledger, prices, undefined, now);
    service = new RunService(tracker, runs, github, now, queue, null, null, routing, gate);
    const run = await service.start(projectId, ticketId, "build");
    stick("1");
    expect((await pass(11)).at(-1)).toBe("restarted");
    expect((await ledger.get(run.id))?.state).toBe("reserved");
    stick("2");
    expect((await pass(11)).at(-1)).toBe("flagged");
    expect(await runOf(run.id)).toMatchObject({ status: "failed", startedAt: null });
    expect((await ledger.get(run.id))?.state).toBe("released");
  });

  it("GivenAnOutageDropsACheck_WhenTheBackupCheckArrives_ThenTheStuckTaskStartsAgain", async () => {
    await queuedBuild();
    await pass(3);
    // The queue gave up on the next check, so nothing queues another.
    ms += MIN;
    expect(queue.takeDue(now())).toHaveLength(1);
    expect(await pass(7)).toEqual([]);
    expect(await pass(1)).toEqual(["restarted"]);
    expect(github.cancelled).toEqual(["1"]);
  });

  it("GivenGitHubCantBeRead_WhenChecked_ThenItLooksAgainAndCancelsNothing", async () => {
    await queuedBuild();
    github.agentJob = async () => {
      throw new Error("GitHub answered 502");
    };
    expect(await pass(12)).toEqual(Array(12).fill("waiting"));
    expect(github.cancelled).toEqual([]);
  });

  it("GivenAQueuedAgentJob_WhenShown_ThenItWaitsForARunner_AndRunsOnceStarted", async () => {
    const run = await queuedBuild();
    await pass(3);
    const shown = async () => {
      const [t] = await new BoardReader(tracker, runs).tickets(projectId);
      const [flight] = await service.inFlight(projectId);
      return { board: runLabel(t!.summary.run!, ms), wait: flight!.runnerWaitSince };
    };
    expect(await shown()).toEqual({
      board: "Build waiting for a GitHub runner · 3 min",
      wait: (await runOf(run.id)).runnerWaitSince,
    });
    github.jobs.set("1", { state: "started", queuedSince: null });
    await pass(1);
    expect(await shown()).toEqual({ board: "Building · 4 min", wait: null });
  });

  /** The queue refuses only the nth check asked for, as a short outage does. */
  const refuseCheck = (nth: number) => {
    const schedule = queue.scheduleCheck.bind(queue);
    let asked = 0;
    queue.scheduleCheck = async (check) => {
      if (++asked === nth) throw new Error("queue unavailable");
      return schedule(check);
    };
  };

  it("GivenTheBackupCheckCantBeQueued_WhenTheJobIsStuck_ThenTheMinuteChecksStillRestartIt", async () => {
    refuseCheck(2);
    const run = await queuedBuild();
    expect((await runOf(run.id)).runnerWaitSince).not.toBeNull();
    expect(await pass(11)).toEqual([...Array(10).fill("waiting"), "restarted"]);
    expect(github.cancelled).toEqual(["1"]);
  });

  it("GivenTheFirstCheckCantBeQueued_WhenTheJobIsStuck_ThenTheBackupCheckRestartsIt", async () => {
    refuseCheck(1);
    await queuedBuild();
    expect(await pass(12)).toEqual(["restarted"]);
    expect(github.cancelled).toEqual(["1"]);
  });

  it("GivenNoCheckCanBeQueued_WhenStarted_ThenTheTaskShowsNoWaitItCouldNotClear", async () => {
    queue.scheduleCheck = async () => {
      throw new Error("queue unavailable");
    };
    const run = await service.start(projectId, ticketId, "build");
    expect((await runOf(run.id)).runnerWaitSince).toBeNull();
  });
});
