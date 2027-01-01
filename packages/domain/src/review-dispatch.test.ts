import { beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryCodeHost,
  InMemoryReviewDispatchLedger,
  REVIEW_DISPATCHES_MAX,
  type ChangedFile,
  type PullRequest,
  type ReviewDispatch,
  type ReviewDispatchReport,
} from "@andy/contracts";
import {
  REVIEW_LOST_AFTER_MS,
  REVIEW_STARTS_PER_DAY,
  REVIEW_STARTS_PER_PULL_HOUR,
  ReviewDispatches,
} from "./review-dispatch";

const REPO = "acme/app";
const P = { id: "ai" };
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const WORKFLOW = ".github/workflows/review-dispatch.yml";

const report = (
  headSha: string,
  security: ReviewDispatchReport["results"][number]["verdict"] = "passed",
): ReviewDispatchReport => ({
  headSha,
  results: [
    { role: "security", verdict: security, body: `security on ${headSha}` },
    { role: "adversarial", verdict: "passed", body: `adversarial on ${headSha}` },
  ],
});

describe("ReviewDispatches", () => {
  let host: InMemoryCodeHost;
  let ledger: InMemoryReviewDispatchLedger;
  let at: Date;
  let reviews: ReviewDispatches;

  const setPr = (
    number: number,
    over: Partial<PullRequest> = {},
    files = [".github/workflows/ci.yml"],
    complete = true,
  ) =>
    host.pullRequests.set(number, {
      pullRequest: {
        number,
        state: "open",
        draft: false,
        title: "t",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "claude/x",
        headSha: H1,
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/${number}`,
        ...over,
      },
      files: { items: files.map((path) => ({ path }) as ChangedFile), complete },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
  const records = async () => (await ledger.get(P.id))?.dispatches ?? [];
  const last = async (): Promise<ReviewDispatch> => (await records()).at(-1)!;
  const checks = (sha: string) =>
    host.postedChecks
      .filter((c) => c.sha === sha)
      .map((c) => `${c.check.name}: ${c.check.conclusion ?? c.check.status}: ${c.check.title}`);
  const later = (ms: number) => (at = new Date(at.getTime() + ms));

  beforeEach(() => {
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.files.set(WORKFLOW, "name: Review from main\n");
    ledger = new InMemoryReviewDispatchLedger();
    at = new Date("2026-12-31T10:00:00.000Z");
    reviews = new ReviewDispatches({ ledger, codeHost: host, now: () => at });
    setPr(7);
  });

  it("GivenAReadyPr_WhenUpdated_ThenOneRunStartsWithOnlyThePrAndRecordIdsAndBothChecksRun", async () => {
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("started: run 1");
    const d = await last();
    expect(host.workflowRuns.get("1")).toMatchObject({
      workflow: "review-dispatch.yml",
      inputs: { pr_number: "7", dispatch_id: d.id },
    });
    expect(d).toMatchObject({ headSha: H1, runId: "1", status: "open", attempt: 1 });
    expect(checks(H1)).toEqual([
      "security-review-main: in_progress: Reviewing this commit",
      "adversarial-review-main: in_progress: Reviewing this commit",
    ]);
  });

  it("GivenTheSameCommitAgain_WhenUpdated_ThenNothingStarts", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("already started");
    expect(host.workflowRuns.size).toBe(1);
  });

  it.each([
    [{ draft: true }, "draft"],
    [{ fromFork: true }, "fork"],
    [{ state: "closed" as const }, "isn't open"],
    [{ intoDefaultBranch: false }, "default branch"],
    [{ headRef: "dependabot/npm/x" }, "Dependabot"],
  ])("GivenAPrThatGetsNoReview_WhenUpdated_ThenSkipped (%o)", async (over, why) => {
    setPr(7, over);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain(why);
    expect(await reviews.pullRequestUpdated(P, REPO, 404)).toContain("couldn't be read");
    expect(host.workflowRuns.size).toBe(0);
  });

  it("GivenAPrItsOwnReviewsCover_WhenUpdated_ThenNoSecondReviewStarts", async () => {
    setPr(7, {}, ["apps/web/src/a.tsx", "docs/x.md"]);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("own review workflows");
    expect(host.postedChecks).toEqual([]);
    // A file list cut short may hide a workflow.
    setPr(7, {}, ["apps/web/src/a.tsx"], false);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("started");
  });

  it.each([
    ["private", { private: true }, true],
    ["without the workflow", {}, false],
    ["whose default branch isn't main", { defaultBranch: "trunk" }, true],
  ])("GivenARepo %s_WhenUpdated_ThenNothingStartsOrIsPosted", async (_, over, hasFile) => {
    const url = `https://github.com/${REPO}`;
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url, ...over },
    ]);
    if (hasFile) host.files.set(WORKFLOW, "name: Review from main\n");
    reviews = new ReviewDispatches({ ledger, codeHost: host, now: () => at });
    setPr(7);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("no review workflow");
    expect(host.workflowRuns.size).toBe(0);
    expect(host.postedChecks).toEqual([]);
    expect(await records()).toEqual([]);
  });

  it("GivenALostReview_WhenTheRepoLostItsWorkflow_ThenItIsGivenUpAndTheCheckSaysSo", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    later(REVIEW_LOST_AFTER_MS);
    host.files.delete(WORKFLOW);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(checks(H1).at(-1)).toBe("adversarial-review-main: neutral: Not reviewed");
    expect((await last()).status).toBe("lost");
  });

  it("GivenAProjectAtItsDailyCap_WhenAnotherProjectsPrIsUpdated_ThenItsReviewsStart", async () => {
    for (let n = 1; n <= REVIEW_STARTS_PER_DAY + 1; n++) {
      setPr(n);
      await reviews.pullRequestUpdated(P, REPO, n);
    }
    expect(host.workflowRuns.size).toBe(REVIEW_STARTS_PER_DAY);
    expect(await reviews.pullRequestUpdated({ id: "other" }, REPO, 7)).toContain("started");
  });

  it("GivenReviewsOfACommit_WhenAskedIfTheyPassed_ThenOnlyBothPassesOnThatCommitCount", async () => {
    const passed = (over: { number?: number; headSha?: string } = {}, repo = REPO) =>
      reviews.passedOn(P.id, repo, { number: 7, headSha: H1, ...over });
    expect(await passed()).toBe(false);
    await reviews.pullRequestUpdated(P, REPO, 7);
    expect(await passed()).toBe(false);
    await reviews.report(P.id, REPO, (await last()).id, "1", report(H1));
    expect(await passed()).toBe(true);
    expect(await passed({ headSha: H2 })).toBe(false);
    expect(await passed({ number: 8 })).toBe(false);
    expect(await passed({}, "acme/other")).toBe(false);
    // AI-1506: the text is this commit's or none.
    const body = report(H1).results.find((r) => r.role === "security")!.body;
    const pr = { number: 7, headSha: H1 };
    expect(await reviews.reviewOn(P.id, REPO, pr, "security")).toBe(body);
    expect(await reviews.reviewOn(P.id, REPO, { ...pr, headSha: H2 }, "security")).toBeNull();
    for (const [sha, verdict] of [
      [H2, "failed"],
      ["c".repeat(40), "skipped"],
      ["d".repeat(40), "not_reviewed"],
    ] as const) {
      setPr(7, { headSha: sha });
      await reviews.pullRequestUpdated(P, REPO, 7);
      const d = await last();
      await reviews.report(P.id, REPO, d.id, d.runId!, report(sha, verdict));
      expect(await passed({ headSha: sha })).toBe(false);
    }
  });

  it("GivenANewCommit_WhenUpdated_ThenTheOldReviewEndsAndItsLateResultIsDropped", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    const first = await last();
    setPr(7, { headSha: H2 });
    await reviews.pullRequestUpdated(P, REPO, 7);
    expect((await records()).map((d) => [d.headSha, d.status])).toEqual([
      [H1, "superseded"],
      [H2, "open"],
    ]);
    expect(host.workflowRuns.get("1")?.run.conclusion).toBe("cancelled");
    expect(checks(H1).at(-1)).toBe("adversarial-review-main: neutral: Not reviewed");
    expect(await reviews.report(P.id, REPO, first.id, "1", report(H1))).toBe(false);
    expect(await reviews.isOpenRun(P.id, REPO, "1")).toBe(false);
    expect(await reviews.isOpenRun(P.id, REPO, "2")).toBe(true);
    // Back on the first commit: it is reviewed again.
    setPr(7, { headSha: H1 });
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("started: run 3");
  });

  it("GivenANewCommitWhileTheRunStarts_WhenItsIdArrives_ThenThatRunIsCancelledAndPostsNothing", async () => {
    const start = host.dispatchWorkflow.bind(host);
    let pushed = false;
    host.dispatchWorkflow = async (...args) => {
      const run = await start(...args);
      if (!pushed) {
        pushed = true;
        setPr(7, { headSha: H2 });
        await reviews.pullRequestUpdated(P, REPO, 7);
      }
      return run;
    };
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("newer commit");
    expect(host.workflowRuns.get("1")?.run.conclusion).toBe("cancelled");
    expect(host.workflowRuns.get("2")?.run.conclusion).toBeNull();
    expect(checks(H1).some((c) => c.includes("in_progress"))).toBe(false);
  });

  it("GivenAnOpenReview_WhenRead_ThenOnlyItsOwnRunGetsTheCommit", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    const { id } = await last();
    expect(await reviews.read(P.id, REPO, id, "1")).toEqual({
      repo: REPO,
      pullNumber: 7,
      headSha: H1,
      baseRef: "main",
      previous: [],
    });
    expect(await reviews.read(P.id, REPO, id, "2")).toBeNull();
    expect(await reviews.read(P.id, "acme/other", id, "1")).toBeNull();
    expect(await reviews.read("other", REPO, id, "1")).toBeNull();
    expect(await reviews.read(P.id, REPO, crypto.randomUUID(), "1")).toBeNull();
    await ledger.update(P.id, (s) => ({
      state: { dispatches: s!.dispatches.map((d) => ({ ...d, runId: null })) },
      result: null,
    }));
    expect(await reviews.read(P.id, REPO, id, "1")).toBe("starting");
  });

  it("GivenAResult_WhenReported_ThenKeptOnceAndTheNextReviewContinuesFromIt", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    const { id } = await last();
    expect(await reviews.report(P.id, REPO, id, "9", report(H1))).toBe(false);
    expect(await reviews.report(P.id, REPO, id, "1", report(H2))).toBe(false);
    expect(await reviews.report(P.id, "acme/other", id, "1", report(H1))).toBe(false);
    expect(await reviews.report(P.id, REPO, id, "1", report(H1, "failed"))).toBe(true);
    expect(await reviews.report(P.id, REPO, id, "1", report(H1))).toBe(false);
    expect(await last()).toMatchObject({
      status: "done",
      results: [
        { role: "security", verdict: "failed" },
        { role: "adversarial", verdict: "passed" },
      ],
    });
    expect(checks(H1).slice(-2)).toEqual([
      "security-review-main: failure: Failed: see the findings",
      "adversarial-review-main: success: Passed",
    ]);
    setPr(7, { headSha: H2 });
    await reviews.pullRequestUpdated(P, REPO, 7);
    const next = await last();
    const view = await reviews.read(P.id, REPO, next.id, "2");
    expect(view).toMatchObject({
      previous: [
        { role: "security", headSha: H1, body: `security on ${H1}` },
        { role: "adversarial", headSha: H1 },
      ],
    });
    // A reviewer that didn't finish keeps its earlier review; the other's is replaced.
    await reviews.report(P.id, REPO, next.id, "2", report(H2, "not_reviewed"));
    expect((await ledger.getReviews(P.id, REPO, 7)).map((r) => [r.role, r.headSha])).toEqual([
      ["security", H1],
      ["adversarial", H2],
    ]);
  });

  it("GivenThePrsHourlyCap_WhenPushedAgain_ThenNoRunStartsUntilAnHourLater", async () => {
    for (let i = 0; i <= REVIEW_STARTS_PER_PULL_HOUR; i++) {
      setPr(7, { headSha: String(i).repeat(40) });
      await reviews.pullRequestUpdated(P, REPO, 7);
      later(60_000);
    }
    expect(host.workflowRuns.size).toBe(REVIEW_STARTS_PER_PULL_HOUR);
    expect(checks("6".repeat(40))).toEqual([
      "security-review-main: neutral: Not reviewed",
      "adversarial-review-main: neutral: Not reviewed",
    ]);
    // The commit the cap refused isn't reviewed, and neither is the older one any more.
    expect((await records()).some((d) => d.status === "open")).toBe(false);
    later(60 * 60_000);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("started");
  });

  it("GivenTheProjectsDailyCap_WhenAnotherPrOpens_ThenItWaitsForTheNextDay", async () => {
    for (let n = 100; n < 100 + REVIEW_STARTS_PER_DAY; n++) {
      setPr(n);
      await reviews.pullRequestUpdated(P, REPO, n);
    }
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("skipped: over a cap");
    expect(host.workflowRuns.size).toBe(REVIEW_STARTS_PER_DAY);
    later(14 * 60 * 60_000);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("started");
  });

  it("GivenTheHostRefusesTheStart_WhenUpdated_ThenTheRecordEndsAndTheChecksSaySo", async () => {
    host.failDispatch = new Error("no such workflow");
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("failed");
    expect((await last()).status).toBe("not_started");
    expect(checks(H1)).toEqual([
      "security-review-main: neutral: Not reviewed",
      "adversarial-review-main: neutral: Not reviewed",
    ]);
    host.failDispatch = null;
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("started");
  });

  it("GivenARefusedStart_WhenSwept_ThenTriedAgainUpToThreeTimes", async () => {
    host.failDispatch = new Error("502");
    await reviews.pullRequestUpdated(P, REPO, 7);
    expect(host.postedChecks.at(-1)?.check.summary).toContain("tried again");
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(host.postedChecks.at(-1)?.check.summary).toContain("Push to try again");
    expect((await records()).map((d) => [d.attempt, d.status])).toEqual([
      [1, "not_started"],
      [2, "not_started"],
      [3, "not_started"],
    ]);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
  });

  it.each([
    ["refused", "started: run 1"],
    ["lost", "started: run 2"],
  ])("GivenA%sReviewSweptWhileADraft_WhenTurnedReady_ThenItStarts", async (kind, started) => {
    if (kind === "refused") host.failDispatch = new Error("502");
    await reviews.pullRequestUpdated(P, REPO, 7);
    host.failDispatch = null;
    later(REVIEW_LOST_AFTER_MS);
    setPr(7, { draft: true });
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    setPr(7);
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe(started);
  });

  it("GivenANewCommitWhileALostReviewsPrIsUnreadable_WhenSwept_ThenOnlyTheNewReviewIsOpen", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    later(REVIEW_LOST_AFTER_MS);
    const read = host.getPullRequest.bind(host);
    host.getPullRequest = async () => {
      host.getPullRequest = read;
      setPr(7, { headSha: H2 });
      await reviews.pullRequestUpdated(P, REPO, 7);
      return null;
    };
    await reviews.sweep(P.id);
    expect(await reviews.isOpenRun(P.id, REPO, "1")).toBe(false);
    expect(await reviews.isOpenRun(P.id, REPO, "2")).toBe(true);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
  });

  it.each(["refused", "lost"])(
    "GivenA%sReviewWhosePrCantBeRead_WhenSwept_ThenTheNextPassTriesAgainForADay",
    async (kind) => {
      if (kind === "refused") host.failDispatch = new Error("502");
      await reviews.pullRequestUpdated(P, REPO, 7);
      host.failDispatch = null;
      later(REVIEW_LOST_AFTER_MS);
      const read = host.getPullRequest.bind(host);
      host.getPullRequest = () => Promise.reject(new Error("502"));
      expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
      host.getPullRequest = () => Promise.resolve(null);
      expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
      host.getPullRequest = read;
      expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 1 });
      // Unreadable for a day: given up, with what to do.
      host.getPullRequest = () => Promise.resolve(null);
      later(24 * 60 * 60_000);
      expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
      expect(host.postedChecks.at(-1)?.check.summary).toContain("Push to try again");
      expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
    },
  );

  it.each(["refused", "lost"])(
    "GivenA%sReview_WhenTheRestartCantBeSaved_ThenTheNextPassStartsIt",
    async (kind) => {
      if (kind === "refused") host.failDispatch = new Error("502");
      await reviews.pullRequestUpdated(P, REPO, 7);
      host.failDispatch = null;
      later(REVIEW_LOST_AFTER_MS);
      const update = ledger.update.bind(ledger);
      let calls = 0;
      ledger.update = (...args) =>
        ++calls === 2 ? Promise.reject(new Error("contention")) : update(...args);
      expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
      expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 1 });
    },
  );

  it("GivenThreeAttemptsOnACommit_WhenThePrIsReopened_ThenNoMoreStartUntilANewCommit", async () => {
    host.failDispatch = new Error("502");
    await reviews.pullRequestUpdated(P, REPO, 7);
    await reviews.pullRequestUpdated(P, REPO, 7);
    await reviews.sweep(P.id);
    expect((await records()).map((d) => d.attempt)).toEqual([1, 2, 3]);
    host.failDispatch = null;
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("used all their attempts");
    setPr(7, { headSha: H2 });
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("started: run 1");
  });

  it("GivenALostReviewOfAPrAtItsHourlyCap_WhenSwept_ThenGivenUpAndNotTriedAgain", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    later(REVIEW_LOST_AFTER_MS);
    const first = await last();
    await ledger.update(P.id, (s) => ({
      state: {
        dispatches: [
          ...Array.from({ length: REVIEW_STARTS_PER_PULL_HOUR }, () => ({
            ...first,
            id: crypto.randomUUID(),
            headSha: H2,
            status: "superseded" as const,
            createdAt: at.toISOString(),
          })),
          ...s!.dispatches,
        ],
      },
      result: null,
    }));
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(host.workflowRuns.size).toBe(1);
    expect((await last()).status).toBe("lost");
    expect(host.postedChecks.at(-1)?.check.summary).toContain("in the last hour, the most allowed");
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
  });

  it("GivenARefusedStart_WhenSweptAfterItWorks_ThenOnlyThePrsNewestRecordIsStarted", async () => {
    host.failDispatch = new Error("502");
    await reviews.pullRequestUpdated(P, REPO, 7);
    setPr(8);
    await reviews.pullRequestUpdated(P, REPO, 8);
    host.failDispatch = null;
    // PR 7 was reopened meanwhile: its running review is left alone.
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("started: run 1");
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 1 });
    expect((await last()).pullNumber).toBe(8);
    expect(await reviews.isOpenRun(P.id, REPO, "1")).toBe(true);
  });

  it("GivenARunWithNoResult_WhenSwept_ThenStartedAgainUpToThreeTimes", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
    later(REVIEW_LOST_AFTER_MS);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 1 });
    later(REVIEW_LOST_AFTER_MS);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 1 });
    later(REVIEW_LOST_AFTER_MS);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect((await records()).map((d) => [d.attempt, d.status])).toEqual([
      [1, "not_started"],
      [2, "not_started"],
      [3, "lost"],
    ]);
    expect(host.workflowRuns.get("1")?.run.conclusion).toBe("cancelled");
    expect(checks(H1).at(-1)).toBe("adversarial-review-main: neutral: Not reviewed");
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
  });

  it("GivenALostRunOfAClosedPr_WhenSwept_ThenNotStartedAgain", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    setPr(7, { state: "merged" });
    later(REVIEW_LOST_AFTER_MS);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenChecksCantBePosted_WhenAReviewRuns_ThenItStillStartsAndSettles", async () => {
    host.postCheck = () => Promise.reject(new Error("403"));
    host.cancelWorkflowRun = () => Promise.reject(new Error("403"));
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("started: run 1");
    expect(await reviews.report(P.id, REPO, (await last()).id, "1", report(H1))).toBe(true);
    setPr(7, { headSha: H2 });
    await reviews.pullRequestUpdated(P, REPO, 7);
    setPr(7, { headSha: "c".repeat(40) });
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("started: run 3");
  });

  it("GivenAFullLedger_WhenAnotherStarts_ThenTheOldestGoesWithItsKeptReview", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    const first = await last();
    await reviews.report(P.id, REPO, first.id, "1", report(H1));
    await ledger.update(P.id, (s) => ({
      state: {
        dispatches: [
          s!.dispatches[0]!,
          ...Array.from({ length: REVIEW_DISPATCHES_MAX - 1 }, () => ({
            ...first,
            id: crypto.randomUUID(),
            pullNumber: 8,
            status: "done" as const,
            createdAt: "2026-12-30T10:00:00.000Z",
          })),
        ],
      },
      result: null,
    }));
    setPr(9);
    await reviews.pullRequestUpdated(P, REPO, 9);
    expect(await records()).toHaveLength(REVIEW_DISPATCHES_MAX);
    expect(await ledger.getReviews(P.id, REPO, 7)).toEqual([]);
  });
});
