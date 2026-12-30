import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type HeadCheck,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFixRuns } from "./ci-fix-runs";
import {
  PLATFORM_STOP_RETRY_AFTER_MS,
  isPlatformStop,
  platformHealed,
  platformProblemOf,
  retriesOnItsOwn,
  freePlatformStop,
} from "./platform-stops";
import { RunService, type RunResult } from "./runs";
import { SyncRuns, syncsStoppedOn, ofBuildRun } from "./sync-runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-1394: a fix or update from main the platform stopped runs once more once it works again.

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const HOUR = 3_600_000;

const executorSaid = (problem: string, rest = "") =>
  `The executor ran the project's checks after the agent and they did not pass (${problem}); nothing was pushed.${rest}`;
const BROKE = executorSaid(
  'the check ran a different command: "bash /tmp/agent/sync-checks.sh; echo \\"exit code: $?\\""',
  " The agent's change is kept as the change-x artifact of https://github.com/a/b/actions/runs/1 for 7 days.",
);
const REALLY_FAILED = executorSaid(
  "the checks didn't all pass (no success marker with this run's nonce)",
);

const fixOutput = (outcome: "fixed" | "not_fixed", reason = "") => ({
  outcome,
  summary:
    outcome === "fixed" ? "Fixed the type error." : "Fixed it, but the executor's checks failed.",
  reason,
  verification: [{ command: "pnpm test", passed: true, output: "ok" }],
});
const syncStopped = (reason: string) => ({
  outcome: "checks_failed",
  summary: "Merged main.",
  conflictFiles: ["a.ts"],
  reason,
  verification: [{ command: "pnpm test", passed: true, output: "ok" }],
});

describe("platformProblemOf", () => {
  it("GivenExecutorReasons_WhenRead_ThenOnlyABrokenCheckRunIsThePlatforms", () => {
    expect(platformProblemOf(BROKE)).toMatch(/^the check ran a different command/);
    expect(platformProblemOf(executorSaid("the checks did not run"))).toBe(
      "the checks did not run",
    );
    expect(
      platformProblemOf(
        executorSaid("no execution log (the check step never ran Claude Code to the end)"),
      ),
    ).toMatch(/^no execution log \(/);
    expect(
      platformProblemOf(executorSaid("the Bash call failed in the sandbox: denied")),
    ).not.toBeNull();
    expect(
      platformProblemOf(
        executorSaid("the sandbox blocked a file the checks read (CODEOWNERS): Exit code 1"),
      ),
    ).toMatch(/^the sandbox blocked a file/);
    expect(platformProblemOf(REALLY_FAILED)).toBeNull();
    expect(platformProblemOf(executorSaid("the check run changed .git: HEAD"))).toBeNull();
    expect(platformProblemOf("The failing test needs a credential.")).toBeNull();
    expect(platformProblemOf(null)).toBeNull();
  });
});

describe("platformHealed", () => {
  const at = (iso: string) => new Date(iso);
  const stop = {
    id: "stop",
    step: "fix",
    endedAt: "2026-12-30T00:00:00.000Z",
    fixRun: { outcome: "not_fixed", reason: BROKE },
  } as unknown as Run;
  const pushed = (startedAt: string, step: "fix" | "sync" = "fix") =>
    ({
      id: `p-${startedAt}`,
      step,
      startedAt,
      fixRun: step === "fix" ? { outcome: "fixed", pushedSha: sha("c") } : null,
      syncRun: step === "sync" ? { outcome: "synced", pushedSha: sha("c") } : null,
    }) as unknown as Run;

  it("GivenALaterPush_WhenAsked_ThenThePlatformWorksAgain", () => {
    const now = at("2026-12-30T01:00:00.000Z");
    expect(platformHealed(stop, [], now)).toBe(false);
    expect(platformHealed(stop, [pushed("2026-12-29T23:00:00.000Z")], now)).toBe(false);
    expect(platformHealed(stop, [pushed("2026-12-30T00:10:00.000Z")], now)).toBe(true);
    expect(platformHealed(stop, [pushed("2026-12-30T00:10:00.000Z", "sync")], now)).toBe(true);
  });

  it("GivenNoProof_WhenTheWaitPasses_ThenItRetriesAnyway", () => {
    const later = new Date(Date.parse(stop.endedAt!) + PLATFORM_STOP_RETRY_AFTER_MS);
    expect(platformHealed(stop, [], later)).toBe(true);
  });
});

describe("platform stops", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let fixer: CiFixRuns;
  let sync: SyncRuns;
  let projectId: string;
  const clock = () => now;
  const tick = (ms = 60_000) => {
    now = new Date(now.getTime() + ms);
  };

  async function agentPr(n: number, head: string) {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: `Ticket ${n}`,
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size: "S",
        sizeReason: "small",
      },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    const run = await runs.start(projectId, ticket.id, "build");
    await runs.context(run.id, run.executor!);
    const url = `${REPO.url}/pull/${n}`;
    const branch = `agent/${ticket.key}/${run.id}`;
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch,
      pullRequest: url,
    });
    const red: HeadCheck = {
      name: "ci",
      status: "completed",
      conclusion: "failure",
      sourceId: "15368",
      id: null,
    };
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft: false,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: head,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [red], complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, branch };
  }

  const runsOf = async (ticketId: string, step: Run["step"]) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === step);
  const ticketOf = async (id: string) => (await tracker.getTicket(projectId, id))!;
  const comments = async (id: string) =>
    (await tracker.listEvents(projectId, id))
      .filter((e) => e.kind === "comment")
      .map((e) => e.body ?? "");
  const completed = async (n: number) =>
    fixer.checkCompleted((await tracker.getProject(projectId))!, {
      headSha: host.pullRequests.get(n)!.pullRequest.headSha,
      pullRequestNumbers: [n],
    });

  async function report(run: Run, result: Partial<RunResult>) {
    tick();
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
    tick();
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-30T00:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    const quota = new InMemoryQuotaStore();
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock, null, null, host);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, quota);
    sync = new SyncRuns(tracker, store, runs, host, clock, quota);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  describe("a fix task", () => {
    async function stoppedFix(n = 40) {
      const pr = await agentPr(n, sha("a"));
      await completed(n);
      const [fix] = await runsOf(pr.ticket.id, "fix");
      await report(fix!, { output: fixOutput("not_fixed", BROKE) });
      return { pr, fix: fix! };
    }

    it("GivenTheExecutorsCheckRunBroke_WhenReported_ThenNothingIsFlaggedAndTheTicketIsToldItRetries", async () => {
      const { pr, fix } = await stoppedFix();

      expect(isPlatformStop((await store.get(fix.id))!)).toBe(true);
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(false);
      const said = await comments(pr.ticket.id);
      expect(said.at(-1)).toContain("This is the platform's fault, not the PR's");
      expect(said.some((c) => c.startsWith("Needs you"))).toBe(false);
    });

    it("GivenNoProofYet_WhenTheSweepLooks_ThenNoSecondFixStarts", async () => {
      const { pr } = await stoppedFix();
      await completed(40);
      expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(1);
    });

    it("GivenAnotherFixInTheProjectPushed_WhenTheSweepLooks_ThenOneMoreFixRunsOnTheSameHead", async () => {
      const { pr } = await stoppedFix();
      const other = await agentPr(41, sha("d"));
      await completed(41);
      const [otherFix] = await runsOf(other.ticket.id, "fix");
      await report(otherFix!, {
        output: fixOutput("fixed"),
        branch: other.branch,
        headSha: sha("e"),
      });

      await completed(40);

      const fixes = await runsOf(pr.ticket.id, "fix");
      expect(fixes).toHaveLength(2);
      expect(fixes[0]!.fixRun?.headSha).toBe(sha("a"));
    });

    it("GivenTheRetryStopsToo_WhenReported_ThenTheTicketIsFlaggedAndNoThirdFixStarts", async () => {
      const { pr } = await stoppedFix();
      tick(PLATFORM_STOP_RETRY_AFTER_MS);
      await completed(40);
      const [retry] = await runsOf(pr.ticket.id, "fix");
      expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(2);

      await report(retry!, { output: fixOutput("not_fixed", BROKE) });

      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(true);
      tick(PLATFORM_STOP_RETRY_AFTER_MS);
      await completed(40);
      expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(2);
    });

    it("GivenTheProjectsChecksReallyFailed_WhenReported_ThenItFlagsAndNeverRetriesAsToday", async () => {
      const pr = await agentPr(40, sha("a"));
      await completed(40);
      const [fix] = await runsOf(pr.ticket.id, "fix");
      await report(fix!, { output: fixOutput("not_fixed", REALLY_FAILED) });

      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(true);
      tick(PLATFORM_STOP_RETRY_AFTER_MS);
      await completed(40);
      expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(1);
    });
  });

  describe("an update from main", () => {
    async function stoppedSync() {
      const pr = await agentPr(50, sha("a"));
      host.pullRequests.get(50)!.checks = { items: [], complete: true };
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await runsOf(pr.ticket.id, "sync");
      await report(first!, { output: syncStopped(BROKE) });
      return { pr, first: first! };
    }

    it("GivenTheExecutorsCheckRunBroke_WhenReported_ThenNoFixTaskStartsAndNothingIsFlagged", async () => {
      const { pr } = await stoppedSync();

      expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(0);
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(false);
      expect((await comments(pr.ticket.id)).at(-1)).toContain("The update from main on PR #50");
    });

    it("GivenThePlatformWorksAgain_WhenMainMoves_ThenTheOneRetryRunsBeforeTheDayIsOut", async () => {
      const { pr } = await stoppedSync();
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf(pr.ticket.id, "sync")).toHaveLength(1);

      tick(PLATFORM_STOP_RETRY_AFTER_MS);
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf(pr.ticket.id, "sync")).toHaveLength(2);
    });

    /** A ticket a Claude session works on, its PR #`n` linked, no build run (AI-715). */
    async function sessionPr(n: number, head: string) {
      const ticket = await tracker.createTicket(projectId, { title: `Session ${n}` }, "andy");
      for (const to of ["ready", "in_progress", "ready_for_review"] as const) {
        await tracker.updateTicket(
          projectId,
          ticket.id,
          { stage: { to, forced: true, reason: null } },
          "andy",
        );
      }
      const url = `${REPO.url}/pull/${n}`;
      await tracker.linkPullRequest(
        projectId,
        ticket.id,
        { number: n, url, state: "open" },
        "system",
      );
      host.pullRequests.set(n, {
        pullRequest: {
          number: n,
          state: "open",
          draft: false,
          title: ticket.title,
          bodyFirstLine: "",
          fromFork: false,
          intoDefaultBranch: true,
          headRef: "claude/project-thread-x",
          headSha: head,
          baseRef: "main",
          url,
        },
        files: { items: [], complete: true },
        checks: { items: [], complete: true },
        commits: { items: [], complete: true },
      });
      host.conflictsWithDefault.add(head);
      return ticket;
    }

    /** Another PR in the project gets a fix that pushes: proof the check run works again. */
    async function anotherFixPushes() {
      const other = await agentPr(41, sha("d"));
      await completed(41);
      const [otherFix] = await runsOf(other.ticket.id, "fix");
      await report(otherFix!, {
        output: fixOutput("fixed"),
        branch: other.branch,
        headSha: sha("e"),
      });
    }

    it.each([
      ["a platform stop retries once another fix pushes", BROKE, 2],
      ["a real checks_failed stop still waits the day", REALLY_FAILED, 1],
    ])("GivenASessionPr_When%s_ThenItsUpdatesMatch", async (_, reason, expected) => {
      const ticket = await sessionPr(60, sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await runsOf(ticket.id, "sync");
      await report(first!, { output: syncStopped(reason) });
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf(ticket.id, "sync")).toHaveLength(1);

      await anotherFixPushes();
      await sync.defaultBranchMoved(projectId);

      expect(await runsOf(ticket.id, "sync")).toHaveLength(expected);
    });

    it("GivenARealChecksFailedStop_WhenAsked_ThenItStillWaitsTheWholeDay", () => {
      const ended = "2026-12-30T00:00:00.000Z";
      const record = { buildRunId: "b", headSha: sha("a"), outcome: "checks_failed" };
      const stop = (reason: string) =>
        [
          { id: "s", step: "sync", endedAt: ended, syncRun: { ...record, reason } },
        ] as unknown as Run[];
      const later = new Date(Date.parse(ended) + 7 * HOUR);
      expect(syncsStoppedOn(stop(REALLY_FAILED), ofBuildRun("b"), sha("a"), later, true)).toBe(
        true,
      );
      expect(syncsStoppedOn(stop(BROKE), ofBuildRun("b"), sha("a"), later, true)).toBe(false);
      expect(syncsStoppedOn(stop(BROKE), ofBuildRun("b"), sha("a"), later, false)).toBe(true);
    });
  });

  it("GivenAnEarlierFixOnTheHead_WhenAsked_ThenTheStopIsFinal", () => {
    const fix = (id: string, reason: string) =>
      ({
        id,
        step: "fix",
        executor: { repo: "r", ref: "x", externalId: "1" },
        fixRun: { pullRequest: "u", headSha: sha("a"), outcome: "not_fixed", reason },
      }) as unknown as Run;
    expect(retriesOnItsOwn(fix("b", BROKE), [fix("b", BROKE)])).toBe(true);
    expect(retriesOnItsOwn(fix("b", BROKE), [fix("b", BROKE), fix("a", BROKE)])).toBe(false);
    expect(retriesOnItsOwn(fix("b", REALLY_FAILED), [])).toBe(false);
    // Only a head's first platform stop is free; the retry's stop counts (security review).
    const all = [fix("b", BROKE), fix("a", BROKE)];
    expect(freePlatformStop(all[1]!, all)).toBe(true);
    expect(freePlatformStop(all[0]!, all)).toBe(false);
  });
});
