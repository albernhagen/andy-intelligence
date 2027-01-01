import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  MAX_FIX_RUNS_PER_PR,
  type HeadCheck,
  type MainRerun,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFixRuns, MAX_FIX_PRS_PER_TICK } from "./ci-fix-runs";
import { mainFixTicket } from "./main-fixes";
import { MainRedHold } from "./main-red-hold";
import { MISSING_CHECK_AFTER_MS } from "./missing-checks";
import { RunService } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-1566: a PR that fails only what main fails too, for the same reason, waits for main's own fix.

const REPO = {
  fullName: "albernhagen/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/medi",
};
const sha = (c: string) => c.repeat(40);
const RED = sha("1");
const NEXT = sha("2");
const HEAD = sha("a");
/** PR #`n`'s head: #832 is the PR most tests use. */
const headOf = (n: number) => (n === 832 ? HEAD : String(n).padStart(40, "0"));
const NOW = new Date("2027-01-01T04:03:00.000Z");
/** Main's failed run of `ci`, and the PR's. */
const MAIN_RUN = 1;
const PR_RUN = 2;

const check = (
  name: string,
  conclusion: HeadCheck["conclusion"],
  id: number,
  extra: Partial<HeadCheck> = {},
): HeadCheck => ({ name, status: "completed", conclusion, sourceId: "15368", id, ...extra });
const running = (name: string, id: number) => check(name, null, id, { status: "in_progress" });

describe("a red PR while main is red", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let queues: InMemoryMergeQueueStore;
  let runs: RunService;
  let fixer: CiFixRuns;
  let hold: MainRedHold;
  let projectId: string;
  let logs: string[];
  const clock = () => now;

  const project = async () => (await tracker.getProject(projectId))!;
  const ticket = async (id: string) => (await tracker.getTicket(projectId, id))!;
  const stateOf = async (runId: string) => (await store.get(runId))!.prFix;
  const fixes = async (ticketId: string) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === "fix");
  const onMain = (at: string, ...items: HeadCheck[]) =>
    host.commitChecks.set(at, { items, complete: true });
  const tip = (at: string) => void host.branches.set(`${REPO.fullName}#main`, at);

  /** Main's round on `RED`, as the merge queue's record keeps it. */
  async function round(outcome: MainRerun["outcome"], over: Partial<MainRerun> = {}) {
    const q = await queues.get(REPO.fullName);
    const mainRerun: MainRerun = {
      sha: RED,
      checks: ["ci"],
      ids: [MAIN_RUN],
      at: NOW.toISOString(),
      outcome,
      fix: null,
      fixTries: 0,
      fixTriedAt: null,
      ...over,
    };
    await queues.put({ ...q, mainRerun }, q.version);
  }

  function open(n: number, headRef: string, checks: HeadCheck[]) {
    const url = `${REPO.url}/pull/${n}`;
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft: false,
        title: `PR ${n}`,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef,
        headSha: headOf(n),
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: checks, complete: true },
      commits: { items: [], complete: true },
    });
    host.behindDefault.add(headOf(n));
    return url;
  }

  /** A ticket whose build opened PR #`n`, with `checks` on its head. */
  async function agentPr(
    n: number,
    checks: HeadCheck[],
    over: { title?: string; body?: string } = {},
  ) {
    const created = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: over.title ?? `Ticket ${n}`,
        body: over.body ?? "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size: "S",
        sizeReason: "small",
      },
      "andy",
    );
    const stage = { to: "ready" as const, forced: false, reason: null };
    await tracker.updateTicket(projectId, created.id, { stage }, "andy");
    const build = await runs.start(projectId, created.id, "build");
    const branch = `agent/${created.key}/${build.id}`;
    const pullRequest = open(n, branch, checks);
    await runs.context(build.id, build.executor!);
    await runs.report(build.id, build.executor!, {
      status: "succeeded",
      summary: "done",
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      output: buildOutput,
      branch,
      pullRequest,
    });
    return { n, ticketId: created.id, buildId: build.id };
  }

  /** A finished check's event on PR #`n`. */
  const checksDone = async (n: number, headSha = headOf(n)) =>
    fixer.checkCompleted(await project(), { headSha, pullRequestNumbers: [n] });

  const redPr = (n = 832, ...more: HeadCheck[]) =>
    agentPr(n, [check("ci", "failure", PR_RUN), check("e2e", "success", 3), ...more]);

  /** A PR held for a main that is red at `RED`. */
  async function held(n = 832) {
    const pr = await redPr(n);
    await checksDone(n);
    expect(await stateOf(pr.buildId)).toMatchObject({
      waiting: "main_red",
      wantedHeadSha: headOf(n),
    });
    return pr;
  }

  beforeEach(async () => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
    now = NOW;
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.requiredChecks = [
      { name: "ci", sourceId: null },
      { name: "e2e", sourceId: null },
      { name: "adversarial-review", sourceId: null },
    ];
    tip(RED);
    onMain(RED, check("ci", "failure", MAIN_RUN), check("e2e", "success", 9));
    queues = new InMemoryMergeQueueStore();
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
    hold = new MainRedHold({ host, rounds: queues, tracker, runs: store, now: clock });
    fixer.mainRed = hold;
    projectId = (await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  describe("the same failure", () => {
    it.each([
      ["neither log names a test file", "error TS2322", "error TS2322"],
      ["there is no log", null, null],
      ["both name the same one", "FAIL src/a.test.ts > x", "FAIL src/a.test.ts > x"],
      ["main fails more", "FAIL src/a.test.ts", "FAIL src/a.test.ts\nFAIL src/b.test.ts"],
    ])("Given_%s_WhenThePrsChecksFail_ThenItsFixWaitsForMain", async (_, own, main) => {
      if (own !== null) host.checkLogs.set(PR_RUN, own);
      if (main !== null) host.checkLogs.set(MAIN_RUN, main);
      const pr = await redPr();
      await checksDone(832);

      expect(await fixes(pr.ticketId)).toEqual([]);
      expect(await stateOf(pr.buildId)).toMatchObject({ waiting: "main_red", wantedHeadSha: HEAD });
      expect((await ticket(pr.ticketId)).needsAttention).toBe(false);
    });

    it("GivenMoreFailingTestFilesThanAStoredRecordKeeps_WhenListedInAnotherOrder_ThenStillTheSame", async () => {
      const files = Array.from({ length: 41 }, (_, i) => `FAIL src/t${i}.test.ts`);
      host.checkLogs.set(MAIN_RUN, files.join("\n"));
      host.checkLogs.set(PR_RUN, files.toReversed().join("\n"));
      await held();
    });

    it("GivenThePrsFixesAreUsedUp_WhenMainFailsTheSame_ThenTheTicketIsNotFlagged", async () => {
      const pr = await redPr();
      onMain(RED, check("ci", "success", MAIN_RUN));
      for (let i = 0; i < MAX_FIX_RUNS_PER_PR; i++) {
        const head = sha(String(3 + i));
        host.pullRequests.get(832)!.pullRequest.headSha = head;
        await checksDone(832, head);
        const fix = (await fixes(pr.ticketId)).find((f) => f.status !== "succeeded");
        await runs.context(fix!.id, fix!.executor!);
        await runs.report(fix!.id, fix!.executor!, {
          status: "succeeded",
          summary: null,
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          output: {
            outcome: "fixed",
            summary: "Fixed.",
            reason: "",
            verification: [{ command: "pnpm test", passed: true, output: "ok" }],
          },
          branch: `agent/${(await ticket(pr.ticketId)).key}/${pr.buildId}`,
          headSha: HEAD,
        });
      }
      host.pullRequests.get(832)!.pullRequest.headSha = HEAD;
      onMain(RED, check("ci", "failure", MAIN_RUN));
      await checksDone(832);

      expect(await fixes(pr.ticketId)).toHaveLength(MAX_FIX_RUNS_PER_PR);
      expect((await ticket(pr.ticketId)).needsAttention).toBe(false);
      expect(await stateOf(pr.buildId)).toMatchObject({ waiting: "main_red" });
    });
  });

  describe("another failure", () => {
    it.each([
      [
        "a test file main doesn't fail",
        "FAIL src/a.test.ts\nFAIL src/new.test.ts",
        "FAIL src/a.test.ts",
      ],
      ["a test file while main's log names none", "FAIL src/new.test.ts", "error TS2322"],
      ["no test file while main's log names one", "error TS2322", "FAIL src/a.test.ts"],
    ])("GivenThePrFails_%s_WhenItsChecksFinish_ThenItsFixStarts", async (_, own, main) => {
      host.checkLogs.set(PR_RUN, own);
      host.checkLogs.set(MAIN_RUN, main);
      const pr = await redPr();
      await checksDone(832);
      expect(await fixes(pr.ticketId)).toHaveLength(1);
    });

    it("GivenThePrAlsoFailsACheckMainPasses_WhenItsChecksFinish_ThenItsFixStarts", async () => {
      const pr = await agentPr(832, [check("ci", "failure", PR_RUN), check("e2e", "failure", 3)]);
      await checksDone(832);
      expect((await fixes(pr.ticketId))[0]!.fixRun!.checks).toEqual(["ci", "e2e"]);
    });

    it("GivenAnOpenReviewFinding_WhenItsChecksFinish_ThenItsFixStartsWithBoth", async () => {
      host.prComments.set(832, [
        {
          author: "github-actions[bot]",
          body: [
            "<!-- adversarial-review -->",
            `<!-- reviewed-sha: ${HEAD} -->`,
            "### ❌ Adversarial review: 1 blocker or should-fix",
            "",
            "| Severity | Finding | Where | Failing scenario | Fix |",
            "|---|---|---|---|---|",
            "| should-fix | No test | `a.ts:1` | none | add one |",
          ].join("\n"),
        },
      ]);
      const pr = await redPr(832, check("adversarial-review", "failure", 4));
      await checksDone(832);
      expect((await fixes(pr.ticketId))[0]!.fixRun!.checks).toEqual(["ci", "adversarial-review"]);
    });

    it("GivenTheFixMainTicketsOwnPr_WhenItFailsTheSameCheck_ThenItsFixStarts", async () => {
      const { title, body } = mainFixTicket(REPO.fullName, RED, [{ name: "ci", url: REPO.url }]);
      const pr = await agentPr(835, [check("ci", "failure", PR_RUN), check("e2e", "success", 3)], {
        title,
        body: body!,
      });
      await checksDone(835);
      expect(await fixes(pr.ticketId)).toHaveLength(1);
    });

    it("GivenTheRoundsFixTicketWasRetitled_WhenItsPrFails_ThenItsFixStarts", async () => {
      const pr = await redPr();
      const fix = { projectId, ticketId: pr.ticketId, key: "MEDI-1", recovered: false };
      await round("failed", { fix });
      await checksDone(832);
      expect(await fixes(pr.ticketId)).toHaveLength(1);
    });
  });

  it.each([
    ["main's tip", "branchSha"],
    ["main's checks", "listHeadChecks"],
    ["a check's log", "checkLog"],
  ] as const)(
    "GivenGitHubFailsToRead_%s_WhenThePrIsRed_ThenItsFixStartsAndItIsLogged",
    async (_, call) => {
      const pr = await redPr();
      const real = host[call].bind(host) as (...args: unknown[]) => Promise<unknown>;
      let failed = false;
      vi.spyOn(host, call).mockImplementation((async (...args: unknown[]) => {
        const mains = call !== "listHeadChecks" || args[1] === RED;
        if (mains && !failed) {
          failed = true;
          throw new Error("502");
        }
        return real(...args);
      }) as never);
      await checksDone(832);
      expect(failed).toBe(true);
      expect(await fixes(pr.ticketId)).toHaveLength(1);
      expect(logs.some((l) => l.includes("main's checks not read") && l.includes("502"))).toBe(
        true,
      );
    },
  );

  describe("main has no new result yet", () => {
    it("GivenItsReRunIsGoing_WhenThePrFailsTheSame_ThenItWaitsAndADifferentTestDoesNot", async () => {
      await round("running");
      onMain(RED, running("ci", 11), check("e2e", "success", 9));
      host.checkLogs.set(MAIN_RUN, "FAIL src/a.test.ts");
      host.checkLogs.set(PR_RUN, "FAIL src/a.test.ts");
      await held(832);

      host.checkLogs.set(22, "FAIL src/b.test.ts");
      const other = await agentPr(833, [check("ci", "failure", 22), check("e2e", "success", 3)]);
      await checksDone(833);
      expect(await fixes(other.ticketId)).toHaveLength(1);
    });

    it.each([
      ["running", [running("ci", 12)]],
      ["not reported yet", []],
    ])("GivenANewerCommitsCheckIs_%s_WhenLookedAt_ThenThePrsKeepWaiting", async (_, items) => {
      const pr = await held();
      await round("failed");
      tip(NEXT);
      onMain(NEXT, ...items);
      await fixer.next(projectId);
      // And one that failed only now waits too.
      const late = await held(833);

      expect(host.branchUpdates).toEqual([]);
      for (const p of [pr, late]) {
        expect(await fixes(p.ticketId)).toEqual([]);
        expect(await stateOf(p.buildId)).toMatchObject({ waiting: "main_red" });
      }
    });

    it("GivenNoRoundWasRecorded_WhenANewerCommitsCheckRuns_ThenOnlyAPrThatWaitedStillWaits", async () => {
      const pr = await held();
      tip(NEXT);
      onMain(NEXT, running("ci", 12));
      await fixer.next(projectId);
      expect(await stateOf(pr.buildId)).toMatchObject({ waiting: "main_red" });

      const fresh = await redPr(833);
      await checksDone(833);
      expect(await fixes(fresh.ticketId)).toHaveLength(1);
    });

    it("GivenTheCheckNeverRunsOnTheNewerCommit_WhenTheRestFinishedLongAgo_ThenTheFixStarts", async () => {
      const pr = await held();
      await round("failed");
      tip(NEXT);
      onMain(NEXT, check("docs", "success", 12, { completedAt: NOW.toISOString() }));
      now = new Date(NOW.getTime() + MISSING_CHECK_AFTER_MS);
      await fixer.next(projectId);
      expect(await fixes(pr.ticketId)).toHaveLength(1);
    });
  });

  describe("main is green again", () => {
    const green = () => {
      tip(NEXT);
      onMain(NEXT, check("ci", "success", 12), check("e2e", "success", 13));
    };

    it("GivenAWaitingPr_WhenMainsChecksPass_ThenMainIsMergedInAndAFixStartsOnlyIfTheNewHeadFails", async () => {
      const pr = await held();
      green();
      await fixer.mainChecked(projectId);
      expect(host.branchUpdates).toEqual([{ fullName: REPO.fullName, number: 832, sha: HEAD }]);
      expect(await fixes(pr.ticketId)).toEqual([]);
      expect(await stateOf(pr.buildId)).toMatchObject({ waiting: null, wantedHeadSha: null });

      const merged = host.pullRequests.get(832)!;
      merged.pullRequest.headSha = sha("b");
      merged.checks = {
        items: [check("ci", "success", 20), check("e2e", "success", 21)],
        complete: true,
      };
      await checksDone(832, sha("b"));
      expect(await fixes(pr.ticketId)).toEqual([]);

      merged.checks.items[0] = check("ci", "failure", 22);
      await checksDone(832, sha("b"));
      expect(await fixes(pr.ticketId)).toHaveLength(1);
    });

    it("GivenMoreWaitingPrsThanThePassCap_WhenMainsChecksPass_ThenTenAreUpdatedAndThenTheRest", async () => {
      await tracker.updateProject(projectId, { runsAtOnce: 4 });
      for (let n = 1; n <= MAX_FIX_PRS_PER_TICK + 2; n++) await held(n);
      green();
      await fixer.mainChecked(projectId);
      expect(host.branchUpdates).toHaveLength(MAX_FIX_PRS_PER_TICK);
      await fixer.sweep(await project());
      expect(host.branchUpdates).toHaveLength(MAX_FIX_PRS_PER_TICK + 2);
    });

    it("GivenThePrAlreadyHasGreenMain_WhenItStillFails_ThenItsFixStarts", async () => {
      const pr = await held();
      green();
      host.behindDefault.delete(HEAD);
      await fixer.mainChecked(projectId);
      expect(host.branchUpdates).toEqual([]);
      expect(await fixes(pr.ticketId)).toHaveLength(1);
    });

    it("GivenTwoChecksWereRed_WhenOnlyOneIsGreenAgain_ThenThePrKeepsWaiting", async () => {
      onMain(RED, check("ci", "failure", MAIN_RUN), check("e2e", "failure", 9));
      const pr = await agentPr(832, [check("ci", "failure", PR_RUN), check("e2e", "failure", 3)]);
      await checksDone(832);
      tip(NEXT);
      onMain(NEXT, check("ci", "success", 12), check("e2e", "failure", 13));
      await fixer.next(projectId);
      expect(await stateOf(pr.buildId)).toMatchObject({ waiting: "main_red" });
      expect(host.branchUpdates).toEqual([]);
    });

    it.each([
      [
        "the project is paused",
        async () => void (await tracker.updateProject(projectId, { paused: true })),
      ],
      ["the PR conflicts", async () => void host.conflictsWithDefault.add(HEAD)],
      ["GitHub finds a conflict", async () => void host.conflicting.add(832)],
      [
        "GitHub refuses the merge",
        async () => void vi.spyOn(host, "updateBranch").mockRejectedValue(new Error("403")),
      ],
    ])("GivenThat_%s_WhenMainsChecksPass_ThenThePrStaysWaitingWithNoFix", async (_, set) => {
      const pr = await held();
      green();
      await set();
      await fixer.mainChecked(projectId);
      expect(host.branchUpdates).toEqual([]);
      expect(await fixes(pr.ticketId)).toEqual([]);
      expect(await stateOf(pr.buildId)).toMatchObject({ waiting: "main_red" });
      // The stall repair may move it: main no longer holds it.
      expect(await hold.waitsOnMain(await project(), await ticket(pr.ticketId), 832)).toBe(false);
    });
  });

  it("GivenManyPrsWaitForMain_WhenATickRuns_ThenAFixThatWaitsForAnotherReasonIsStillLookedAt", async () => {
    for (let n = 1; n <= MAX_FIX_PRS_PER_TICK; n++) await held(n);
    const pr = await agentPr(99, [check("ci", "failure", PR_RUN), check("e2e", "failure", 3)]);
    await tracker.updateProject(projectId, { paused: true });
    await checksDone(99);
    expect(await stateOf(pr.buildId)).toMatchObject({ waiting: "paused" });
    await tracker.updateProject(projectId, { paused: false });
    await fixer.next(projectId);
    expect(await fixes(pr.ticketId)).toHaveLength(1);
  });

  it("GivenASessionPrThatFailsWhatMainFails_WhenSwept_ThenItWaitsThenGetsMain", async () => {
    const t = await tracker.createTicket(projectId, { title: "Session", type: "chore" }, "andy");
    const stage = { to: "ready_for_review" as const, forced: true, reason: null };
    await tracker.updateTicket(projectId, t.id, { stage }, "andy");
    const old = { completedAt: new Date(NOW.getTime() - 3 * 3_600_000).toISOString() };
    const url = open(50, "claude/thread-x", [
      check("ci", "failure", PR_RUN, old),
      check("e2e", "success", 3, old),
    ]);
    const link = { number: 50, url, state: "open" as const };
    await tracker.linkPullRequest(projectId, t.id, link, "system");
    await fixer.sweep(await project());
    expect(await fixes(t.id)).toEqual([]);
    expect(await hold.waitsOnMain(await project(), await ticket(t.id), 50)).toBe(true);

    tip(NEXT);
    onMain(NEXT, check("ci", "success", 12));
    await fixer.sweep(await project());
    expect(host.branchUpdates.map((u) => u.number)).toEqual([50]);
    expect(await fixes(t.id)).toEqual([]);
  });

  describe("waitsOnMain, for the stall repair", () => {
    const asked = async (pr: { n: number; ticketId: string }) =>
      hold.waitsOnMain(await project(), await ticket(pr.ticketId), pr.n);

    it("GivenAPrThatFailsWhatMainFails_WhenAsked_ThenYesUntilItFailsSomethingElse", async () => {
      const pr = await redPr();
      expect(await asked(pr)).toBe(true);
      host.checkLogs.set(PR_RUN, "FAIL src/new.test.ts");
      hold = new MainRedHold({ host, rounds: queues, tracker, runs: store, now: clock });
      expect(await asked(pr)).toBe(false);
    });

    it("GivenAPrThatNeverWaited_WhenMainsChecksJustRun_ThenNo", async () => {
      onMain(RED, running("ci", 11));
      expect(await asked(await redPr())).toBe(false);
    });

    it("GivenAGreenOrClosedPrOrAFailedRead_WhenAsked_ThenNo", async () => {
      const pr = await redPr();
      vi.spyOn(host, "getPullRequest").mockRejectedValueOnce(new Error("502"));
      expect(await asked(pr)).toBe(false);
      host.pullRequests.get(832)!.pullRequest.state = "closed";
      expect(await asked(pr)).toBe(false);
      host.pullRequests.get(832)!.pullRequest.state = "open";
      host.pullRequests.get(832)!.checks.items[0] = check("ci", "success", PR_RUN);
      expect(await asked(pr)).toBe(false);
    });
  });
});
