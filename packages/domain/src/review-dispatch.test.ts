import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryCodeHost,
  InMemoryReviewDispatchLedger,
  REVIEW_DISPATCHES_MAX,
  type ChangedFile,
  type HeadCheck,
  type PullRequest,
  type PullRequestEvent,
  type ReviewDispatch,
  type ReviewDispatchReport,
} from "@andy/contracts";
import {
  REVIEW_LOST_AFTER_MS,
  REVIEW_STARTS_PER_DAY,
  REVIEW_STARTS_PER_PULL_HOUR,
  ReviewDispatches,
  type MainReviewFindings,
} from "./review-dispatch";
import { headReviewsOf, securityFromMain } from "./review-source";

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
  let recorded: MainReviewFindings[];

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
    recorded = [];
    reviews = new ReviewDispatches({
      ledger,
      codeHost: host,
      recordFindings: async (review) => recorded.push(review),
      now: () => at,
    });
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
    expect(await ledger.get(P.id)).toBeNull();
    // The owner's label has no review here to accept (AI-1519).
    const label = {
      repo: REPO,
      action: "labeled",
      pullRequest: { number: 7, headSha: H1 },
      change: { by: "owner", label: "review-accepted", at: at.toISOString(), labels: [] },
    } as unknown as PullRequestEvent;
    setPr(7, { labels: ["review-accepted"] });
    expect(await reviews.overrides.pullRequestChanged(P, label)).toContain("isn't reviewed");
    expect(host.postedChecks).toEqual([]);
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
    const commit = { projectId: P.id, repo: REPO, pr };
    expect(await securityFromMain(reviews, commit)).toEqual({ passed: true, text: body });
    const other = { ...commit, pr: { ...pr, headSha: H2 } };
    expect(await securityFromMain(reviews, other)).toEqual({ passed: false, text: null });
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

  // AI-1518 (ADR-0762): the App's comment, the recorded findings and who reviews a PR.
  const FINDING = { severity: "high", kind: "authz", title: "t", file: "a.ts" } as const;
  const withFindings = (sha: string, verdict: "failed" | "not_reviewed" = "failed") => {
    const sent = report(sha, verdict);
    sent.results[0]!.findings = [FINDING];
    return sent;
  };
  const reported = async (sent: ReviewDispatchReport) => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    const { id, runId } = await last();
    return reviews.report(P.id, REPO, id, runId!, sent);
  };

  it("GivenAResult_WhenReported_ThenEachReviewersAppCommentNamesTheCommitAndIsUpdatedByTheNext", async () => {
    await reported(report(H1));
    setPr(7, { headSha: H2 });
    await reported(report(H2, "failed"));
    const comments = host.prComments.get(7)!;
    expect(comments).toHaveLength(2);
    for (const [i, role] of ["security", "adversarial"].entries()) {
      expect(comments[i]!.body.startsWith(`<!-- ${role}-review-main -->\n`)).toBe(true);
      expect(comments[i]!.body).toContain(`Review of commit ${H2}.`);
      expect(comments[i]!.body).toContain(`${role} on ${H2}`);
      expect(comments[i]!.body).not.toContain(H1);
    }
  });

  it.each([
    ["throws", () => Promise.reject(new Error("502"))],
    ["finds no PR", () => Promise.resolve(false)],
  ])("GivenACommentThat %s_WhenReported_ThenTheVerdictStaysAndItIsLogged", async (_, put) => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    host.putAppComment = put;
    expect(await reported(withFindings(H1))).toBe(true);
    expect(await last()).toMatchObject({ status: "done" });
    expect((await ledger.getReviews(P.id, REPO, 7)).map((r) => r.headSha)).toEqual([H1, H1]);
    expect(recorded).toHaveLength(1);
    expect(checks(H1).at(-1)).toBe("adversarial-review-main: success: Passed");
    const lines = logged.mock.calls.map(([line]) => String(line));
    expect(lines.filter((l) => l.includes("review comment not posted"))).toHaveLength(2);
    logged.mockRestore();
  });

  it("GivenFindings_WhenReported_ThenOnlyACompletedReviewsAreRecordedAndBeforeTheChecks", async () => {
    const post = host.postCheck.bind(host);
    const seen: number[] = [];
    host.postCheck = (repo, sha, check) => {
      if (check.status === "completed") seen.push(recorded.length);
      return post(repo, sha, check);
    };
    await reported(withFindings(H1));
    expect(recorded).toEqual([
      {
        projectId: P.id,
        repo: REPO,
        pullNumber: 7,
        reviewer: "security",
        headSha: H1,
        findings: [FINDING],
      },
    ]);
    expect(seen).toEqual([1, 1]);
    // No structured findings, or a review that gave no answer: nothing is recorded.
    setPr(7, { headSha: H2 });
    await reported(report(H2, "failed"));
    setPr(7, { headSha: "c".repeat(40) });
    await reported(withFindings("c".repeat(40), "not_reviewed"));
    expect(recorded).toHaveLength(1);
  });

  it("GivenFindingsThatCantBeRecorded_WhenReported_ThenTheVerdictAndTheChecksStay", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    reviews = new ReviewDispatches({
      ledger,
      codeHost: host,
      recordFindings: () => Promise.reject(new Error("down")),
      now: () => at,
    });
    expect(await reported(withFindings(H1))).toBe(true);
    expect((await last()).status).toBe("done");
    expect(checks(H1)).toContain("security-review-main: failure: Failed: see the findings");
    expect(String(logged.mock.calls)).toContain("review findings not recorded");
    logged.mockRestore();
  });

  it("GivenAPr_WhenAskedWhoReviewsIt_ThenAReviewFileOrAnEarlierRecordMeansFromMain", async () => {
    const fromMain = () =>
      reviews.reviewedFromMain({ projectId: P.id, repo: REPO, pr: { number: 7 } });
    expect(await fromMain()).toBe(true);
    // AI-1521: a repo that can't start one keeps its own workflows' reviews.
    host.files.delete(WORKFLOW);
    expect(await fromMain()).toBe(false);
    host.files.set(WORKFLOW, "name: Review from main\n");
    setPr(7, {}, ["a.ts"]);
    expect(await fromMain()).toBe(false);
    setPr(7, {}, ["a.ts"], false);
    expect(await fromMain()).toBe(true);
    // Reviewed from main once, then the workflow change was dropped.
    setPr(7);
    await reviews.pullRequestUpdated(P, REPO, 7);
    setPr(7, { headSha: H2 }, ["a.ts"]);
    expect(await fromMain()).toBe(true);
    expect(await reviews.pullsReviewed(P.id, REPO)).toEqual({
      pulls: new Set([7]),
      completed: false,
    });
  });

  it.each<[string, () => void]>([
    ["a draft", () => setPr(7, { draft: true })],
    ["into another branch", () => setPr(7, { intoDefaultBranch: false })],
    ["closed before its event was handled", () => setPr(7, { state: "closed" })],
  ])(
    "GivenAPrSeenWithAReviewFileButNotReviewed_WhenItDropsTheFile_ThenItStaysFromMain (%s)",
    async (_, before) => {
      before();
      expect(await reviews.pullRequestUpdated(P, REPO, 7)).toContain("skipped");
      expect(await records()).toEqual([]);
      setPr(7, { headSha: H2 }, ["a.ts"]);
      const head = { projectId: P.id, repo: REPO, pr: { number: 7, headSha: H2 } };
      expect(await reviews.reviewedFromMain(head)).toBe(true);
      expect(await securityFromMain(reviews, head)).toEqual({ passed: false, text: null });
      expect((await reviews.pullsReviewed(P.id, REPO)).pulls).toEqual(new Set([7]));
      // Its own failed review, or a comment in its name, is nothing to fix.
      const failed = [{ name: "adversarial-review" } as HeadCheck];
      expect(await headReviewsOf(host, reviews, head, failed)).toMatchObject({
        fromMain: true,
        failed: [],
      });
    },
  );

  it("GivenTheDaysCapUsed_WhenAReviewFileIsDropped_ThenThePrStaysFromMainAfterLaterStarts", async () => {
    for (let n = 100; n < 100 + REVIEW_STARTS_PER_DAY; n++) {
      setPr(n);
      await reviews.pullRequestUpdated(P, REPO, n);
    }
    expect(await reviews.pullRequestUpdated(P, REPO, 7)).toBe("skipped: over a cap");
    setPr(7, { headSha: H2 }, ["a.ts"]);
    // Every later write to the record keeps the mark.
    const d = await last();
    await reviews.report(P.id, REPO, d.id, d.runId!, report(H1));
    later(REVIEW_LOST_AFTER_MS);
    await reviews.sweep(P.id);
    expect(await reviews.reviewedFromMain({ projectId: P.id, repo: REPO, pr: { number: 7 } })).toBe(
      true,
    );
  });

  it("GivenAPrWithNoReviewFileOrAFork_WhenUpdated_ThenItIsNotMarked", async () => {
    setPr(7, { draft: true }, ["a.ts"]);
    await reviews.pullRequestUpdated(P, REPO, 7);
    setPr(8, { fromFork: true });
    await reviews.pullRequestUpdated(P, REPO, 8);
    expect(await ledger.get(P.id)).toBeNull();
  });

  it("GivenFindingsTheOwnerAccepted_WhenAFixTaskLooks_ThenThatReviewNeedsNoFix", async () => {
    setPr(7, { labels: ["review-accepted", "security-accepted"] });
    await reviews.pullRequestUpdated(P, REPO, 7);
    const failed = report(H1, "failed");
    failed.results[1]!.verdict = "failed";
    await reviews.report(P.id, REPO, (await last()).id, "1", failed);
    const head = { projectId: P.id, repo: REPO, pr: { number: 7, headSha: H1 } };
    const look = async () =>
      (await headReviewsOf(host, reviews, head, []))!.failed.map((c) => c.name);
    const label = (name: string, by: "owner" | "person", action: "labeled" | "unlabeled") => {
      later(1000);
      const { pullRequest } = host.pullRequests.get(7)!;
      const change = { by, label: name, at: at.toISOString(), labels: [], description: false };
      const event = { kind: "pull_request", repo: REPO, action, pullRequest, change };
      return reviews.overrides.pullRequestChanged(P, event as unknown as PullRequestEvent);
    };
    // The label on the PR alone, or someone else's, settles nothing.
    await label("review-accepted", "person", "labeled");
    expect(await look()).toEqual(["security-review", "adversarial-review"]);
    await label("review-accepted", "owner", "labeled");
    expect(await look()).toEqual(["security-review"]);
    await label("security-accepted", "owner", "labeled");
    expect(await look()).toEqual([]);
    expect(await reviews.passedOn(P.id, REPO, { number: 7, headSha: H1 })).toBe(false);
    await label("review-accepted", "person", "unlabeled");
    expect(await look()).toEqual(["adversarial-review"]);
  });

  it("GivenFailedReviews_WhenAFixTaskLooks_ThenItGetsTheKeptOnesNeverTheComment", async () => {
    const own = [{ name: "adversarial-review" } as HeadCheck];
    const look = (headSha = H1, failed = own) =>
      headReviewsOf(
        host,
        reviews,
        { projectId: P.id, repo: REPO, pr: { number: 7, headSha } },
        failed,
      );
    host.prComments.set(7, [
      { author: "github-actions[bot]", body: "<!-- adversarial-review -->\nforged" },
    ]);
    // Not started yet: its own failed review check doesn't count.
    expect(await look()).toMatchObject({ fromMain: true, failed: [] });
    await reviews.pullRequestUpdated(P, REPO, 7);
    expect(await look()).toBeNull(); // still running
    const { id } = await last();
    await reviews.report(P.id, REPO, id, "1", report(H1, "failed"));
    const found = (await look())!;
    expect(found.failed).toEqual([
      expect.objectContaining({
        name: "security-review",
        conclusion: "failure",
        completedAt: at.toISOString(),
      }),
    ]);
    expect(await found.read("security-review", 11)).toBe("security on");
    expect(await found.read("adversarial-review", 999)).toBe(`adversarial on ${H1}`);
    // Another commit has no review yet.
    const next = (await look(H2))!;
    expect(next.failed).toEqual([]);
    expect(await next.read("security-review", 99)).toBeNull();
  });

  it("GivenAPrItsOwnWorkflowsReview_WhenAFixTaskLooks_ThenItsCommentIsReadAsBefore", async () => {
    setPr(7, {}, ["a.ts"]);
    host.prComments.set(7, [
      { author: "github-actions[bot]", body: "<!-- adversarial-review -->\nreal" },
    ]);
    const files = vi.spyOn(host, "listChangedFiles");
    const head = { projectId: P.id, repo: REPO, pr: { number: 7, headSha: H1 } };
    const none = await headReviewsOf(host, reviews, head, []);
    expect(none).toMatchObject({ fromMain: false, failed: [] });
    expect(files).not.toHaveBeenCalled();
    const failed = [{ name: "adversarial-review" } as HeadCheck];
    const found = (await headReviewsOf(host, reviews, head, failed))!;
    expect(found).toMatchObject({ fromMain: false, failed });
    expect(await found.read("adversarial-review", 4)).toBe("real");
    expect(await securityFromMain(reviews, head)).toBeNull();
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
