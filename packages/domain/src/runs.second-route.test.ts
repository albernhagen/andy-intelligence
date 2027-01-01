import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  MAX_FIX_RUNS_PER_PR,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isBranchMovedPush } from "./failure-cause";
import { AFTER_SYNC_LINE } from "./fix-prompt";
import { RunService, type RunResult } from "./runs";
import { syncFailedChecks } from "./runs/second-route";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY, SyncRuns } from "./sync-runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-1365: a stopped update from main or its fix tries a second route before reaching Andy.

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const MOVED = "git push failed: ! [rejected] agent/x -> agent/x (fetch first)";

const checksFailed = {
  outcome: "checks_failed",
  summary: "Merged main; the context check fails.",
  conflictFiles: ["docs/architecture/overview.md"],
  reason: "docs/architecture/overview.md is over its budget after the merge.",
  verification: [
    { command: "pnpm lint", passed: true, output: "ok" },
    { command: "pnpm context:check", passed: false, output: "overview.md: 2100 > 2000 words" },
  ],
};
const fixOutput = (outcome: "fixed" | "not_fixed") => ({
  outcome,
  summary: outcome === "fixed" ? "Trimmed the PR's overview lines." : "Couldn't trim it.",
  reason: outcome === "fixed" ? "" : "The budget needs Andy's call.",
  verification: [{ command: "pnpm context:check", passed: outcome === "fixed", output: "ok" }],
});

describe("isBranchMovedPush", () => {
  it("GivenPushRefusals_WhenRead_ThenOnlyAMovedBranchCounts", () => {
    const run = (error: string) =>
      ({ error, failure: { cause: "result_rejected", evidence: error, platform: false } }) as Run;
    expect(isBranchMovedPush(run(MOVED))).toBe(true);
    expect(isBranchMovedPush(run("git push failed: ! [rejected] (non-fast-forward)"))).toBe(true);
    expect(
      isBranchMovedPush(
        run("git push failed: ! [remote rejected] (protected branch hook declined)"),
      ),
    ).toBe(false);
    expect(isBranchMovedPush({ error: MOVED, failure: null })).toBe(false);
  });
});

describe("syncFailedChecks", () => {
  it("GivenASyncResult_WhenRead_ThenOnlyFailedChecksBecomeTheFixTasksChecks", () => {
    expect(syncFailedChecks(checksFailed, "why")).toEqual([
      { name: "update from main: pnpm context:check", log: "overview.md: 2100 > 2000 words" },
    ]);
    expect(syncFailedChecks({ nonsense: true }, "why")).toEqual([
      { name: "update from main", log: "why" },
    ]);
  });
});

describe("second routes", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let sync: SyncRuns;
  let projectId: string;
  const clock = () => now;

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
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    host.conflictsWithDefault.add(head);
    return { ticket, branch };
  }

  const runsOf = async (ticketId: string, step: Run["step"]) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === step);

  async function report(run: Run, result: Partial<RunResult>) {
    // A minute on, so the tasks a report starts list as newest.
    now = new Date(now.getTime() + 60_000);
    await runs.context(run.id, run.executor!);
    return runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
  }

  const ticketOf = async (id: string) => (await tracker.getTicket(projectId, id))!;
  const noteOf = async (id: string) => {
    const reason = (await ticketOf(id)).needsYouReason;
    return reason?.kind === "system" ? reason.note : (reason?.reason ?? "");
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-11-10T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock, null, null, host);
    sync = new SyncRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  describe("a push rejected because the branch moved", () => {
    it("GivenTheFirstRejection_WhenReported_ThenTheUpdateRunsAgainOnTheNewHeadUnflagged", async () => {
      const pr = await agentPr(40, sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await runsOf(pr.ticket.id, "sync");
      host.pullRequests.get(40)!.pullRequest.headSha = sha("b");

      await report(first!, { status: "failed", executorError: MOVED, summary: MOVED });

      const [again] = await runsOf(pr.ticket.id, "sync");
      expect(again!.id).not.toBe(first!.id);
      expect(again).toMatchObject({ retryOf: first!.id, attempt: 2 });
      expect(again!.syncRun?.headSha).toBe(sha("b"));
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(false);
    });

    it("GivenTheSecondTryRejectedToo_WhenReported_ThenTheTicketIsFlaggedWithBothTries", async () => {
      const pr = await agentPr(40, sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await runsOf(pr.ticket.id, "sync");
      await report(first!, { status: "failed", executorError: MOVED, summary: MOVED });
      const [again] = await runsOf(pr.ticket.id, "sync");

      await report(again!, { status: "failed", executorError: MOVED, summary: MOVED });

      expect(await runsOf(pr.ticket.id, "sync")).toHaveLength(2);
      const note = await noteOf(pr.ticket.id);
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(true);
      expect(note).toContain("on its second try too");
      expect(note).toContain(first!.id);
    });

    it("GivenAPolicyRefusal_WhenReported_ThenItFlagsAtOnceWithNoSecondTry", async () => {
      const pr = await agentPr(40, sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await runsOf(pr.ticket.id, "sync");
      const refused = "git push failed: ! [remote rejected] (protected branch hook declined)";

      await report(first!, { status: "failed", executorError: refused, summary: refused });

      expect(await runsOf(pr.ticket.id, "sync")).toHaveLength(1);
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(true);
    });

    it("GivenTheDailyCapIsUsed_WhenRejected_ThenItFlagsSayingSo", async () => {
      const pr = await agentPr(40, sha("a"));
      for (let i = 0; i < MAX_SYNC_RUNS_PER_PR_PER_DAY; i++) {
        await sync.defaultBranchMoved(projectId);
        const [latest] = await runsOf(pr.ticket.id, "sync");
        if (i < MAX_SYNC_RUNS_PER_PR_PER_DAY - 1) {
          // Earlier syncs that pushed: a new head each time, still conflicting.
          const head = sha(String(i + 1));
          await report(latest!, {
            output: { ...checksFailed, outcome: "synced", reason: "" },
            branch: pr.branch,
            headSha: head,
          });
          host.pullRequests.get(40)!.pullRequest.headSha = head;
          host.conflictsWithDefault.add(head);
        } else {
          await report(latest!, { status: "failed", executorError: MOVED, summary: MOVED });
        }
      }
      expect(await runsOf(pr.ticket.id, "sync")).toHaveLength(MAX_SYNC_RUNS_PER_PR_PER_DAY);
      expect(await noteOf(pr.ticket.id)).toContain(
        `already had ${MAX_SYNC_RUNS_PER_PR_PER_DAY} updates from main today`,
      );
    });
  });

  describe("checks that failed after merging main", () => {
    async function stopped() {
      const pr = await agentPr(40, sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await runsOf(pr.ticket.id, "sync");
      await report(run!, { output: checksFailed });
      return { pr, syncRun: run! };
    }

    it("GivenAStop_WhenReported_ThenOneFixTaskGetsTheFailingChecksAndNothingIsFlagged", async () => {
      const { pr, syncRun } = await stopped();
      const [fix] = await runsOf(pr.ticket.id, "fix");
      expect(fix!.fixRun).toMatchObject({
        afterSync: syncRun.id,
        headSha: sha("a"),
        checks: ["update from main: pnpm context:check"],
      });
      expect(fix!.prompt).toContain(AFTER_SYNC_LINE);
      expect(fix!.prompt).toContain("overview.md: 2100 > 2000 words");
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(false);
      const said = (await tracker.listEvents(projectId, pr.ticket.id))
        .filter((e) => e.kind === "comment")
        .map((e) => e.body);
      expect(said.some((b) => b?.includes("A fix task has the failing checks"))).toBe(true);
      expect(said.some((b) => b?.startsWith("Needs you"))).toBe(false);
    });

    it("GivenTheFixPushedNothing_WhenReported_ThenTheTicketIsFlaggedWithWhatBothTriesDid", async () => {
      const { pr, syncRun } = await stopped();
      const [fix] = await runsOf(pr.ticket.id, "fix");

      await report(fix!, { output: fixOutput("not_fixed") });

      const ticket = await ticketOf(pr.ticket.id);
      expect(ticket.needsYouReason).toMatchObject({ cause: "sync_stopped" });
      const note = await noteOf(pr.ticket.id);
      expect(note).toContain(`checks failed after merging main; ${syncRun.id}`);
      expect(note).toContain(`The fix task given those checks pushed nothing (${fix!.id})`);
    });

    it("GivenTheFixPushedAndTheNextUpdateStopsAgain_WhenReported_ThenItFlagsWithBothTries", async () => {
      const { pr } = await stopped();
      const [fix] = await runsOf(pr.ticket.id, "fix");
      await report(fix!, { output: fixOutput("fixed"), branch: pr.branch, headSha: sha("c") });
      expect((await ticketOf(pr.ticket.id)).needsAttention).toBe(false);
      host.pullRequests.get(40)!.pullRequest.headSha = sha("c");
      host.conflictsWithDefault.add(sha("c"));

      await sync.defaultBranchMoved(projectId);
      const [next] = await runsOf(pr.ticket.id, "sync");
      expect(next!.syncRun?.headSha).toBe(sha("c"));
      await report(next!, { output: checksFailed });

      expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(1);
      const note = await noteOf(pr.ticket.id);
      expect(note).toContain("(checks failed after merging main)");
      expect(note).toContain(`A fix task already tried after the last stop (${fix!.id})`);
      expect(note).toContain("pushed ccccccc");
    });

    it.each([
      ["none uncounted", 0],
      ["one uncounted after main was fixed (AI-1547)", 1],
    ])(
      "GivenThePrsFixTasksAreUsedUp_%s_WhenAStopIsReported_ThenItFlagsWithHowManyRan",
      async (_, uncounted) => {
        const pr = await agentPr(40, sha("a"));
        await sync.defaultBranchMoved(projectId);
        const [run] = await runsOf(pr.ticket.id, "sync");
        const fixLike = run!.syncRun!;
        for (let i = 0; i < MAX_FIX_RUNS_PER_PR + uncounted; i++) {
          const fix = await store.create({
            projectId,
            ticketId: pr.ticket.id,
            step: "fix",
            route: run!.route,
            tier: run!.tier,
            deadline: null,
            prompt: "p",
            maxTurns: 1,
            attempt: 1,
            retryOf: null,
            fixRun: {
              ...fixLike,
              headSha: sha(String(i + 5)),
              checks: ["ci"],
              outcome: "not_fixed",
              answerable: false,
              pushedSha: null,
              reason: null,
              mainRetryAt: i < uncounted ? now.toISOString() : null,
            },
          });
          await store.update(
            fix.id,
            { status: "failed", executor: run!.executor, endedAt: now.toISOString() },
            ["queued"],
          );
        }

        await report(run!, { output: checksFailed });

        expect(await runsOf(pr.ticket.id, "fix")).toHaveLength(MAX_FIX_RUNS_PER_PR + uncounted);
        expect(await noteOf(pr.ticket.id)).toContain(
          `fix tasks are used up (${MAX_FIX_RUNS_PER_PR + uncounted} ran)`,
        );
      },
    );

    it("GivenTheMergeChangesToolingFiles_WhenAStopIsReported_ThenItFlagsWithNoFixTask", async () => {
      const pr = await agentPr(40, sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await runsOf(pr.ticket.id, "sync");

      await report(run!, { output: checksFailed, toolingFiles: ["package.json"] });

      expect(await runsOf(pr.ticket.id, "fix")).toEqual([]);
      expect((await ticketOf(pr.ticket.id)).needsYouReason).toMatchObject({
        cause: "sync_stopped",
      });
    });
  });

  describe("a duplicate start (lost the race to an older task on the ticket)", () => {
    // The store creates a rival a moment older right before this task, as two starts at once do.
    function rivalBefore(step: Run["step"]) {
      const create = store.create.bind(store);
      const lost: string[] = [];
      vi.spyOn(store, "create").mockImplementation(async (input) => {
        if (input.step !== step || lost.length > 0) return create(input);
        const at = now;
        now = new Date(at.getTime() - 1000);
        await create(input);
        now = at;
        const own = await create(input);
        lost.push(own.id);
        return own;
      });
      return lost;
    }

    async function expectQuiet(ticketId: string, lostId: string) {
      const lostRun = (await store.get(lostId))!;
      expect(lostRun.status).toBe("cancelled");
      expect(lostRun.failure ?? null).toBeNull();
      const all = await store.listForTicket(projectId, ticketId);
      expect(all.filter((r) => r.status === "failed")).toEqual([]);
      // No retry of the lost task either.
      expect(all.filter((r) => r.retryOf === lostId)).toEqual([]);
      const ticket = await ticketOf(ticketId);
      expect(ticket.needsAttention).toBe(false);
      expect(ticket.needsYouReason ?? null).toBeNull();
    }

    it("GivenABuildStartRacedOnOneTicket_WhenTheNewerLoses_ThenItEndsCancelledUnflagged", async () => {
      const ticket = await tracker.createTicket(
        projectId,
        {
          type: "feature",
          title: "Raced build",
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
      const lost = rivalBefore("build");

      await expect(runs.start(projectId, ticket.id, "build")).rejects.toMatchObject({
        code: "run_limit",
      });

      expect(lost).toHaveLength(1);
      await expectQuiet(ticket.id, lost[0]!);
    });

    it("GivenAnUpdateFromMainRacedOnOneTicket_WhenTheNewerLoses_ThenItEndsCancelledUnflagged", async () => {
      const pr = await agentPr(40, sha("a"));
      const lost = rivalBefore("sync");

      await sync.defaultBranchMoved(projectId).catch(() => {});

      expect(lost).toHaveLength(1);
      expect(
        (await runsOf(pr.ticket.id, "sync")).filter((r) => r.status !== "cancelled"),
      ).toHaveLength(1);
      await expectQuiet(pr.ticket.id, lost[0]!);
    });
  });
});
