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
import * as routeFallback from "./route-fallback";
import { RunService, type RunResult } from "./runs";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY, SyncRuns } from "./sync-runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-1529 (ADR-0765): a fix or update from main that stopped on failing tests is tried again once
// a later merge to main changes a test file those checks failed in.

const REPO = {
  fullName: "albernhagen/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/medi",
};
const sha = (c: string) => c.repeat(40);
const MAIN = sha("1");
const BROKEN_TEST = "infra/scripts/plan.test.ts";
const PR = 40;

/** The executor's words when its own run of the checks failed; `detail` is the output's end. */
const executorSaid = (detail: string) =>
  `The executor ran the project's checks after the agent and they did not pass (the checks didn't all pass: ${detail}); nothing was pushed.`;
const MAINS_TEST = executorSaid(`FAIL ${BROKEN_TEST} > writes its plan: EROFS: read-only /tmp`);

const NO_CHANGE = "The agent reported the checks fixed but changed no file";
/** The words of a stopped fix's comment that say one more may still run. */
const PROMISE = "main is then merged in and one more may run";

const verification = [{ command: "pnpm test", passed: true, output: "ok" }];
const stoppedSync = (reason = MAINS_TEST, outcome = "checks_failed") => ({
  output: {
    outcome,
    summary: "Merged main.",
    conflictFiles: ["apps/web/board.ts"],
    reason,
    verification,
  },
});
const stoppedFix = (reason = MAINS_TEST) => ({
  output: { outcome: "not_fixed", summary: "Fixed the finding.", reason, verification },
});

describe("a stopped fix or update from main, after main changes the test that stopped it", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let fixer: CiFixRuns;
  let sync: SyncRuns;
  let projectId: string;
  let ticketId: string;
  let branch: string;
  const clock = () => now;
  const tick = (ms = 60_000) => {
    now = new Date(now.getTime() + ms);
  };
  const pr = () => host.pullRequests.get(PR)!;
  const ci = (conclusion: "success" | "failure"): HeadCheck => ({
    name: "ci",
    status: "completed",
    conclusion,
    sourceId: "15368",
    id: null,
  });

  /** Main moves past `MAIN` with a merge that changed `files`. */
  const mainChanged = (...files: string[]) =>
    host.commitRanges.set(`${MAIN}...main`, {
      status: "ahead",
      commits: {
        items: [{ sha: sha("2"), title: "MEDI-841: Fix the tests (#90)" }],
        complete: true,
      },
      files: { items: files, complete: true },
    });

  const runsOf = async (step: Run["step"]) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === step);
  const ticket = async () => (await tracker.getTicket(projectId, ticketId))!;
  const comments = async () =>
    (await tracker.listEvents(projectId, ticketId))
      .filter((e) => e.kind === "comment")
      .map((e) => e.body ?? "");
  const checksDone = async () =>
    fixer.checkCompleted((await tracker.getProject(projectId))!, {
      headSha: pr().pullRequest.headSha,
      pullRequestNumbers: [PR],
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
    now = new Date("2026-12-31T13:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    host.branches.set(`${REPO.fullName}#main`, MAIN);
    const quota = new InMemoryQuotaStore();
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock, null, null, host);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, quota);
    sync = new SyncRuns(tracker, store, runs, host, clock, quota);
    projectId = (await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
    await openPr("S");
  });

  /** A built ticket of `size` whose PR's checks fail: a small one builds on the fast tier. */
  async function openPr(size: "S" | "M") {
    const created = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Board",
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size,
        sizeReason: "sized",
      },
      "andy",
    );
    ticketId = created.id;
    const stage = { to: "ready" as const, forced: false, reason: null };
    await tracker.updateTicket(projectId, ticketId, { stage }, "andy");
    const build = await runs.start(projectId, ticketId, "build");
    branch = `agent/${created.key}/${build.id}`;
    const url = `${REPO.url}/pull/${PR}`;
    await report(build, { output: buildOutput, branch, pullRequest: url });
    host.pullRequests.set(PR, {
      pullRequest: {
        number: PR,
        state: "open",
        draft: false,
        title: created.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: sha("a"),
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [ci("failure")], complete: true },
      commits: { items: [], complete: true },
    });
  }

  describe("an update from main", () => {
    /** The PR conflicts; its update stopped with `result`, and so did the fix task it started. */
    async function stop(result: Partial<RunResult> = stoppedSync()) {
      pr().checks = { items: [], complete: true };
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await runsOf("sync");
      await report(first!, result);
      const [fix] = await runsOf("fix");
      if (fix) await report(fix, stoppedFix());
      return first!;
    }

    it("GivenALaterMergeChangesTheFailedTest_WhenMainMoves_ThenTheOneRetryStartsAtOnce", async () => {
      await stop();
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf("sync")).toHaveLength(1);

      mainChanged(BROKEN_TEST);
      await sync.defaultBranchMoved(projectId);

      const [retry, ...rest] = await runsOf("sync");
      expect(rest).toHaveLength(1);
      expect(retry!.syncRun?.headSha).toBe(sha("a"));
    });

    it("GivenTheRetryStopsToo_WhenMainChangesTheTestAgain_ThenNoFurtherOneStarts", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await sync.defaultBranchMoved(projectId);
      const [retry] = await runsOf("sync");
      await report(retry!, stoppedSync());

      await sync.defaultBranchMoved(projectId);
      tick(48 * 3_600_000);
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf("sync")).toHaveLength(2);
    });

    it.each([
      ["other files", stoppedSync(), ["infra/scripts/other.test.ts", "scripts/plan.ts"]],
      [
        "the test after an unresolved conflict",
        stoppedSync(`Both sides change ${BROKEN_TEST}.`, "conflict_unresolved"),
        [BROKEN_TEST],
      ],
    ])("GivenMainChanges_%s_WhenItMoves_ThenTheHeadWaitsItsDay", async (_, result, files) => {
      await stop(result);
      mainChanged(...files);
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf("sync")).toHaveLength(1);

      tick(24 * 3_600_000);
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf("sync")).toHaveLength(2);
    });

    it("GivenATicketFlaggedSyncStopped_WhenAndyStartsAnUpdate_ThenOneStartsAndNoneFollowsOnItsOwn", async () => {
      await stop();
      expect((await ticket()).needsYouReason).toMatchObject({ cause: "sync_stopped" });

      const started = await sync.requestStart(projectId, ticketId, "andy");

      expect(started).toMatchObject({ step: "sync", syncRun: { headSha: sha("a"), number: PR } });
      expect((await ticket()).needsAttention).toBe(false);
      await report(started, stoppedSync());
      mainChanged(BROKEN_TEST);
      await sync.defaultBranchMoved(projectId);
      expect(await runsOf("sync")).toHaveLength(2);
    });

    it("GivenTheDailyCapIsUsedUp_WhenAndyStartsAnUpdateOnAStoppedOne_ThenItIsRefused", async () => {
      const first = await stop();
      for (let i = 1; i < MAX_SYNC_RUNS_PER_PR_PER_DAY; i++) {
        const { route, tier, prompt, maxTurns, executor, syncRun } = (await store.get(first.id))!;
        const deadline = now.toISOString();
        const more = await store.create({
          ...{ projectId, ticketId, step: "sync", route, tier, prompt, maxTurns, deadline },
          syncRun: { ...syncRun!, headSha: i.toString(16).padStart(40, "0") },
        });
        await store.update(more.id, { executor, status: "failed", endedAt: deadline }, ["queued"]);
      }

      await expect(sync.requestStart(projectId, ticketId, "andy")).rejects.toThrow(
        /already had 10 updates from main in 24 hours/,
      );
      expect((await ticket()).needsAttention).toBe(true);
    });
  });

  describe("a fix task", () => {
    async function stop(reason = MAINS_TEST) {
      await checksDone();
      const [fix] = await runsOf("fix");
      await report(fix!, stoppedFix(reason));
      return fix!;
    }
    /** GitHub made the merge commit: a new head, whose checks fail as the finding is still open. */
    const mergedHead = (head: string) => {
      pr().pullRequest.headSha = head;
      pr().checks = { items: [ci("failure")], complete: true };
    };

    it("GivenALaterMergeChangesTheFailedTest_WhenMainMoves_ThenMainIsMergedInAndOneMoreFixRunsUncounted", async () => {
      await stop();
      expect((await ticket()).needsAttention).toBe(true);
      expect((await comments()).at(-1)).toContain(PROMISE);
      await fixer.mainMoved(projectId);
      expect(host.branchUpdates).toEqual([]);

      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);

      expect(host.branchUpdates).toEqual([{ fullName: REPO.fullName, number: PR, sha: sha("a") }]);
      expect((await ticket()).needsAttention).toBe(false);
      expect((await comments()).at(-1)).toContain(BROKEN_TEST);

      mergedHead(sha("b"));
      await checksDone();
      const [retry, ...earlier] = await runsOf("fix");
      expect(earlier).toHaveLength(1);
      expect(retry!.fixRun?.headSha).toBe(sha("b"));

      // The stopped fix isn't one of the PR's 2: after the retry a second counted one still runs.
      await report(retry!, {
        output: { outcome: "fixed", summary: "Fixed.", reason: "", verification },
        branch,
        headSha: sha("c"),
      });
      mergedHead(sha("c"));
      await checksDone();
      expect(await runsOf("fix")).toHaveLength(3);
    });

    it("GivenASecondTryOnTheSameModelStopsOnMainsTests_WhenReported_ThenNoRetryIsPromisedOrStarts", async () => {
      // A small ticket builds on the fast tier, so its second try runs on the same model.
      await checksDone();
      const [first] = await runsOf("fix");
      await report(first!, { status: "failed", executorError: NO_CHANGE });
      await fixer.next(projectId);
      const [second] = await runsOf("fix");
      expect(second!.tier).toBe(first!.tier);
      await report(second!, stoppedFix());

      expect((await comments()).at(-1)).toContain("no fix task runs on this head again.");
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      expect(host.branchUpdates).toEqual([]);
    });

    it("GivenTheRetryStopsOnMainsTestsToo_WhenMainChangesThemAgain_ThenNoFurtherOneStarts", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      mergedHead(sha("b"));
      await checksDone();
      const [retry] = await runsOf("fix");
      await report(retry!, stoppedFix());

      await fixer.mainMoved(projectId);
      await checksDone();

      expect(host.branchUpdates).toHaveLength(1);
      expect(await runsOf("fix")).toHaveLength(2);
      expect((await ticket()).needsAttention).toBe(true);
    });

    it("GivenTheRetryClaimsAFixItDidntMake_WhenReported_ThenAndyHasTheCauseAndNoneFollows", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      mergedHead(sha("b"));
      await checksDone();
      // The PR has a fix task left, and ADR-0708 would spend it here; ADR-0780 asks Andy instead.
      await report((await runsOf("fix"))[0]!, { status: "failed", executorError: NO_CHANGE });
      await fixer.next(projectId);
      await checksDone();

      expect(await runsOf("fix")).toHaveLength(2);
      expect((await ticket()).needsAttention).toBe(true);
      expect(JSON.stringify((await ticket()).needsYouReason)).toContain(NO_CHANGE);
    });

    it("GivenThePrChangesTheFailedTestItself_WhenMainChangesItToo_ThenNothingStarts", async () => {
      await stop();
      pr().files.items = [{ path: BROKEN_TEST, previousPath: null, additions: 1, deletions: 0 }];
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      expect(host.branchUpdates).toEqual([]);
    });

    it("GivenAFixThatGaveUp_WhenMainChangesATestItsReasonNames_ThenNothingStarts", async () => {
      await stop(`The finding on ${BROKEN_TEST} needs a design decision.`);
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      expect(host.branchUpdates).toEqual([]);
    });

    it("GivenThePausedProject_WhenMainMoves_ThenTheRetryWaitsForTheNextTick", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await tracker.updateProject(projectId, { paused: true });
      await fixer.mainMoved(projectId);
      expect(host.branchUpdates).toEqual([]);

      await tracker.updateProject(projectId, { paused: false });
      await fixer.next(projectId);
      expect(host.branchUpdates).toHaveLength(1);
    });

    it("GivenThePrConflictsWithMain_WhenMainMoves_ThenTheUpdateFromMainMergesItAndTheStopIsntCounted", async () => {
      const fix = await stop();
      mainChanged(BROKEN_TEST);
      host.conflicting.add(PR);
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      await fixer.mainMoved(projectId);
      expect((await store.get(fix.id))!.fixRun?.mainRetryAt ?? null).toBeNull();

      const [update] = await runsOf("sync");
      await store.update(update!.id, { status: "cancelled", endedAt: now.toISOString() }, [
        update!.status,
      ]);
      await fixer.mainMoved(projectId);
      expect((await store.get(fix.id))!.fixRun?.mainRetryAt).toBeTruthy();
      expect(host.branchUpdates).toEqual([]);
    });

    it("GivenGitHubRefusesTheMerge_WhenMainMovesAgain_ThenItIsTriedAgain", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      const refused = vi.spyOn(host, "updateBranch").mockRejectedValueOnce(new Error("403"));
      await fixer.mainMoved(projectId);
      expect((await ticket()).needsAttention).toBe(true);
      await fixer.mainMoved(projectId);
      expect(refused).toHaveBeenCalledTimes(2);
      expect((await ticket()).needsAttention).toBe(false);
    });

    it("GivenATicketFlaggedByTheStoppedFix_WhenAndyStartsAnUpdate_ThenItRunsAndTheFixIsntCounted", async () => {
      const fix = await stop();
      host.behindDefault.add(sha("a"));

      const started = await sync.requestStart(projectId, ticketId, "andy");

      expect(started).toMatchObject({ step: "sync", syncRun: { headSha: sha("a") } });
      expect((await ticket()).needsAttention).toBe(false);
      expect((await store.get(fix.id))!.fixRun?.mainRetryAt).toBeTruthy();
    });

    it("GivenThePrAlreadyHasMain_WhenAndyStartsAnUpdate_ThenItIsRefusedAndTheFlagStays", async () => {
      const fix = await stop();
      await expect(sync.requestStart(projectId, ticketId, "andy")).rejects.toThrow(
        /already has the latest main/,
      );
      expect(await runsOf("sync")).toHaveLength(0);
      expect((await ticket()).needsAttention).toBe(true);
      expect((await store.get(fix.id))!.fixRun?.mainRetryAt ?? null).toBeNull();
    });

    it("GivenTheRetryItselfStopped_WhenAndyStartsAnUpdate_ThenItRunsButTheFixStillCounts", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      mergedHead(sha("b"));
      await checksDone();
      const [retry] = await runsOf("fix");
      await report(retry!, stoppedFix());
      host.behindDefault.add(sha("b"));

      await sync.requestStart(projectId, ticketId, "andy");

      expect(await runsOf("sync")).toHaveLength(1);
      expect((await store.get(retry!.id))!.fixRun?.mainRetryAt ?? null).toBeNull();
    });

    it("GivenTheMergedHeadPassed_WhenALaterHeadsFixStopsOnMainsTests_ThenItGetsItsOwnRetry", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      mergedHead(sha("b"));
      pr().checks = { items: [ci("success")], complete: true };
      await checksDone();
      expect(await runsOf("fix")).toHaveLength(1);

      mergedHead(sha("c"));
      await checksDone();
      const [later] = await runsOf("fix");
      expect(later!.fixRun?.headSha).toBe(sha("c"));
      await report(later!, stoppedFix());
      await fixer.mainMoved(projectId);
      expect(host.branchUpdates.map((u) => u.sha)).toEqual([sha("a"), sha("c")]);
    });

    describe("already retried on a stronger model (AI-1547, ADR-0780)", () => {
      beforeEach(() => openPr("M"));

      /** Both fix tasks on the PR's first head pushed nothing; `second` is the retry's report. */
      async function bothStop(second: Partial<RunResult> = stoppedFix()) {
        const first = await stop();
        await fixer.next(projectId);
        const [retry, ...rest] = await runsOf("fix");
        expect(rest).toHaveLength(1);
        expect([first.tier, retry!.tier]).toEqual(["fast", "strong"]);
        expect((await ticket()).needsAttention).toBe(false);
        await report(retry!, second);
        return retry!;
      }
      /** Main fixed the test, was merged in, and the finding is still open on the new head. */
      async function thirdFix() {
        mainChanged(BROKEN_TEST);
        await fixer.mainMoved(projectId);
        mergedHead(sha("b"));
        await checksDone();
        return (await runsOf("fix"))[0]!;
      }
      const waiting = async () => (await runsOf("build"))[0]!.prFix?.waiting ?? null;
      const pushed = (head: string) => ({
        output: { outcome: "fixed", summary: "Fixed.", reason: "", verification },
        branch,
        headSha: head,
      });

      it.each([
        ["stopped on the test too", stoppedFix()],
        ["gave up", stoppedFix("I could not find the cause.")],
        ["ran out of turns", { status: "failed", summary: "Agent stopped: error_max_turns" }],
        ["hit a usage limit", { status: "failed", summary: "Claude usage limit reached" }],
        ["had its push refused", { status: "failed", executorError: "The push was refused." }],
      ] as const)(
        "GivenTheRetry_%s_WhenMainFixesTheTest_ThenOneMoreFixRunsAndTheFlagGoes",
        async (_, second) => {
          await bothStop(second);
          expect((await ticket()).needsAttention).toBe(true);

          const third = await thirdFix();

          expect(host.branchUpdates.map((u) => u.sha)).toEqual([sha("a")]);
          expect((await ticket()).needsAttention).toBe(false);
          expect(await runsOf("fix")).toHaveLength(3);
          expect(third).toMatchObject({ tier: "strong", fixRun: { headSha: sha("b") } });
        },
      );

      it("GivenTheRetryGaveUp_WhenReported_ThenItsCommentPromisesTheRetryAfterMain", async () => {
        await bothStop(stoppedFix("I could not find the cause."));
        expect((await comments()).at(-1)).toContain(PROMISE);
      });

      it("GivenTheRetryGaveUp_WhenAndyStartsAnUpdate_ThenItRunsAndTheRetryIsntCounted", async () => {
        const retry = await bothStop(stoppedFix("I could not find the cause."));
        host.behindDefault.add(sha("a"));

        await sync.requestStart(projectId, ticketId, "andy");

        expect(await runsOf("sync")).toHaveLength(1);
        expect((await store.get(retry.id))!.fixRun?.mainRetryAt).toBeTruthy();
      });

      it("GivenTheThirdFixPushed_WhenItsHeadFailsToo_ThenNoFourthStartsAndTheNoteSaysThreeRan", async () => {
        await bothStop();
        await report(await thirdFix(), pushed(sha("c")));
        mergedHead(sha("c"));
        await checksDone();

        expect(await runsOf("fix")).toHaveLength(3);
        const reason = (await ticket()).needsYouReason;
        expect(reason).toMatchObject({ cause: "fix_cap" });
        expect(JSON.stringify(reason)).toContain("after 3 fix tasks (ci)");
      });

      it.each([
        ["stops on failing tests", stoppedFix(), BROKEN_TEST],
        // ADR-0708 would try this one again on another head.
        ["claims a fix it didn't make", { status: "failed", executorError: NO_CHANGE }, NO_CHANGE],
      ] as const)(
        "GivenTheThirdFix_%s_WhenMainChangesTheTestAgain_ThenAndyHasTheCauseAndNoneFollows",
        async (_, result, cause) => {
          await bothStop();
          await report(await thirdFix(), result);

          expect((await ticket()).needsAttention).toBe(true);
          expect(JSON.stringify((await ticket()).needsYouReason)).toContain(cause);
          await fixer.mainMoved(projectId);
          await checksDone();
          await fixer.next(projectId);
          await fixer.sweep((await tracker.getProject(projectId))!);
          expect(host.branchUpdates).toHaveLength(1);
          expect(await runsOf("fix")).toHaveLength(3);
        },
      );

      it.each([
        ["the project is paused", "paused", { paused: true }, { paused: false }],
        ["builds are off", "builds_off", { buildEnabled: false }, { buildEnabled: true }],
      ])(
        "GivenThat_%s_WhenMainFixesTheTest_ThenTheRetryWaitsForALaterTick",
        async (_, why, hold, lift) => {
          await bothStop();
          mainChanged(BROKEN_TEST);
          await tracker.updateProject(projectId, hold);
          await fixer.mainMoved(projectId);
          expect(await waiting()).toBe(why);
          expect(host.branchUpdates).toEqual([]);

          await tracker.updateProject(projectId, lift);
          await fixer.next(projectId);
          expect(await waiting()).toBeNull();
          expect(host.branchUpdates).toHaveLength(1);
        },
      );

      it.each([
        ["quota is held", "quota_reserve"],
        ["the cap across projects is reached", "global_cap"],
      ])("GivenThat_%s_WhenMainFixesTheTest_ThenTheRetryWaitsForALaterTick", async (_, why) => {
        await bothStop();
        mainChanged(BROKEN_TEST);
        const held =
          why === "global_cap"
            ? vi.spyOn(runs, "activeCounts").mockResolvedValue({ global: 99 } as never)
            : vi.spyOn(routeFallback, "syncFixQuotaLevel").mockResolvedValue("pause");
        await fixer.mainMoved(projectId);
        expect(await waiting()).toBe(why);
        expect(host.branchUpdates).toEqual([]);

        held.mockRestore();
        await fixer.next(projectId);
        expect(host.branchUpdates).toHaveLength(1);
      });

      it.each([
        ["got a new commit", { headSha: sha("e") }],
        ["was closed", { state: "closed" as const }],
        ["was merged", { state: "merged" as const }],
      ])(
        "GivenThePr_%s_WhenMainFixesTheTest_ThenNothingStartsOnTheOldCommit",
        async (_, change) => {
          await bothStop();
          Object.assign(pr().pullRequest, change);
          pr().checks = { items: [], complete: true };
          mainChanged(BROKEN_TEST);
          await fixer.mainMoved(projectId);
          await fixer.next(projectId);

          expect(host.branchUpdates).toEqual([]);
          expect(await runsOf("fix")).toHaveLength(2);
        },
      );

      it("GivenTwoLooksAtOnce_WhenMainFixedTheTest_ThenOnlyOneFixStarts", async () => {
        await bothStop();
        mainChanged(BROKEN_TEST);
        const other = new CiFixRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
        await Promise.all([fixer.mainMoved(projectId), other.mainMoved(projectId)]);
        mergedHead(sha("b"));
        const project = (await tracker.getProject(projectId))!;
        const head = { headSha: sha("b"), pullRequestNumbers: [PR] };
        await Promise.all([
          fixer.checkCompleted(project, head),
          other.checkCompleted(project, head),
        ]);

        const started = (await runsOf("fix")).filter((r) => r.status !== "cancelled");
        expect(started).toHaveLength(3);
      });
    });

    it("GivenThePrHadItsUncountedRetry_WhenALaterHeadsFixStopsOnMainsTests_ThenItsOwnRetryCounts", async () => {
      await stop();
      mainChanged(BROKEN_TEST);
      await fixer.mainMoved(projectId);
      mergedHead(sha("b"));
      pr().checks = { items: [ci("success")], complete: true };
      await checksDone();
      // A later commit's fix stops on main's tests too: main is merged in, and its retry is the 2nd.
      mergedHead(sha("c"));
      await checksDone();
      await report((await runsOf("fix"))[0]!, stoppedFix());
      await fixer.mainMoved(projectId);
      mergedHead(sha("d"));
      await checksDone();
      expect(await runsOf("fix")).toHaveLength(3);

      // Two counted and one uncounted: no fourth, whatever main does.
      await report((await runsOf("fix"))[0]!, stoppedFix());
      mergedHead(sha("e"));
      await checksDone();
      await fixer.mainMoved(projectId);
      expect(await runsOf("fix")).toHaveLength(3);
      expect((await ticket()).needsYouReason).toMatchObject({ cause: "fix_cap" });
    });

    it("GivenATicketFlaggedByAFixThatGaveUp_WhenAndyStartsAnUpdate_ThenItIsRefused", async () => {
      await stop("It needs a design decision.");
      await expect(sync.requestStart(projectId, ticketId, "andy")).rejects.toThrow(/isn't waiting/);
    });
  });
});
