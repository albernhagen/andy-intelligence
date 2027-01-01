import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryCodeHost,
  InMemoryReviewDispatchLedger,
  REVIEW_DISPATCHES_MAX,
  fakeOpenPrs,
  type OpenPullRequest,
  type PullRequest,
  type PullRequestCommit,
  type PullRequestEvent,
  type RequiredCheck,
  type ReviewDispatchVerdict,
} from "@andy/contracts";
import {
  PLATFORM_REVIEW_STARTS_PER_DAY,
  REVIEW_STARTS_PER_DAY,
  REVIEW_STARTS_PER_PULL_HOUR,
} from "./review-caps";
import { REVIEW_LOST_AFTER_MS, ReviewDispatches } from "./review-dispatch";
import { REVIEW_CATCH_UPS_PER_SWEEP } from "./review-open-pulls";
import { docsOnly } from "./review-required";

const scope = (await import(
  new URL("../../../scripts/review-scope.mjs", import.meta.url).href
)) as unknown as { isDocsOnly: (paths: string[]) => boolean };

// AI-1520 (ADR-0784): a repo whose branch rules take both review checks from the App.

const REPO = "acme/app";
const P = { id: "ai" };
const APP = "42";
const ACTIONS = "15368";
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const WORKFLOW = ".github/workflows/review-dispatch.yml";
const rules = (security: string | null, adversarial: string | null): RequiredCheck[] => [
  { name: "check", sourceId: ACTIONS },
  { name: "security-review", sourceId: security },
  { name: "adversarial-review", sourceId: adversarial },
];

let host: InMemoryCodeHost;
let ledger: InMemoryReviewDispatchLedger;
let reviews: ReviewDispatches;
let at: Date;
let lines: string[];

const later = (ms: number) => (at = new Date(at.getTime() + ms));
interface Shape {
  files?: string[];
  author?: string;
  commits?: PullRequestCommit[];
}
const setPr = (
  number: number,
  over: Partial<PullRequest> = {},
  { files = ["apps/web/src/a.tsx"], author = "andy", commits = [] }: Shape = {},
) => {
  const pullRequest: PullRequest = {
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
    labels: [],
    ...over,
  };
  host.pullRequests.set(number, {
    pullRequest,
    files: {
      items: files.map((path) => ({ path, previousPath: null })),
      complete: true,
    },
    checks: { items: [], complete: true },
    commits: { items: commits, complete: true },
  });
  const { url, draft, fromFork, headRef, headSha, bodyFirstLine, title, state } = pullRequest;
  const items = (fakeOpenPrs(host).get(REPO)?.items ?? []).filter((p) => p.number !== number);
  const listed: OpenPullRequest = {
    ...{ number, url, draft, fromFork, headRef, headSha, bodyFirstLine, title, author },
    authorKind: author.endsWith("[bot]") ? "bot" : "user",
    createdAt: at.toISOString(),
  };
  if (state === "open") items.push(listed);
  fakeOpenPrs(host).set(REPO, { items, complete: true });
};
const update = (number = 7) => reviews.pullRequestUpdated(P, REPO, number);
const sweep = async () => {
  await reviews.sweep(P.id);
  return reviews.catchUp(P.id, REPO);
};
const records = async () => (await ledger.get(P.id))?.dispatches ?? [];
const report = async (security: ReviewDispatchVerdict, adversarial = security, text = "text") => {
  const d = (await records()).at(-1)!;
  return reviews.report(P.id, REPO, d.id, d.runId!, {
    headSha: d.headSha,
    results: [
      { role: "security", verdict: security, body: `security ${text}` },
      { role: "adversarial", verdict: adversarial, body: `adversarial ${text}` },
    ],
  });
};
/** What the merge check and fix tasks read of a PR's reviews on H1. */
const reviewsOf = async (number: number) =>
  (
    await reviews.reviewsOn({ projectId: P.id, repo: REPO, pr: { number, headSha: H1 } })
  )?.results.map((r) => `${r.verdict}: ${r.text}`);
/** The newest check of each name on the commit. */
const checks = (sha = H1) =>
  Object.fromEntries(
    host.postedChecks
      .filter((c) => c.sha === sha)
      .map(({ check: c }) => [c.name, `${c.conclusion ?? c.status}: ${c.title}`]),
  );
const both = (said: string) => ({ "security-review": said, "adversarial-review": said });
const why = (sha = H1) => host.postedChecks.filter((c) => c.sha === sha).at(-1)!.check.summary;
const label = (
  action: "labeled" | "unlabeled",
  name: string,
  by: "owner" | "person" = "owner",
  number = 7,
) => {
  later(60_000);
  const pr = host.pullRequests.get(number)!.pullRequest;
  const others = (pr.labels ?? []).filter((l) => l !== name);
  pr.labels = action === "labeled" ? [...others, name] : others;
  return reviews.overrides.pullRequestChanged(P, {
    repo: REPO,
    action,
    pullRequest: structuredClone(pr),
    change: { by, label: name, at: at.toISOString(), description: false, labels: pr.labels },
  } as unknown as PullRequestEvent);
};

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
  host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  host.files.set(WORKFLOW, "name: Review from main\n");
  host.appId = APP;
  host.requiredChecks = rules(APP, APP);
  ledger = new InMemoryReviewDispatchLedger();
  at = new Date("2026-12-31T00:10:00.000Z");
  reviews = new ReviewDispatches({
    ledger,
    codeHost: host,
    appId: async () => APP,
    platformRepo: "acme/platform",
    now: () => at,
  });
  setPr(7);
});

describe("branch rules name the App for both reviews", () => {
  it("GivenAnOrdinaryPr_WhenItGetsACommit_ThenItIsReviewedAndBothResultsHaveTheRequiredNames", async () => {
    expect(await update()).toBe("started: run 1");
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
    await report("passed", "failed");
    expect(checks()).toEqual({
      "security-review": "success: Passed",
      "adversarial-review": "failure: Failed: see the findings",
    });
    const head = { projectId: P.id, repo: REPO, pr: { number: 7, headSha: H1 } };
    expect(await reviews.reviewedFromMain(head)).toBe(true);
    setPr(7, { headSha: H2 });
    expect(await update()).toBe("started: run 2");
    expect(checks(H2)).toEqual(both("in_progress: Reviewing this commit"));
  });

  it.each([
    ["GitHub Actions", rules(ACTIONS, ACTIONS)],
    ["no source", rules(null, null)],
    ["the App for one review", rules(APP, ACTIONS)],
    ["the App for the one review they require", rules(APP, APP).slice(0, 2)],
    ["the App and Actions for the same check", [...rules(APP, APP), rules(ACTIONS, APP)[1]!]],
  ])("GivenRulesNaming %s_WhenPrsAreUpdatedAndSwept_ThenAsToday", async (_, required) => {
    host.requiredChecks = required;
    setPr(8, {}, { files: [".github/workflows/ci.yml"] });
    expect(await update(7)).toContain("own review workflows");
    expect(await sweep()).toBe(0);
    expect(host.postedChecks).toEqual([]);
    expect(await update(8)).toBe("started: run 1");
    await report("not_reviewed", "skipped");
    expect(await sweep()).toBe(0);
    expect(checks()).toEqual({
      "security-review-main": "neutral: Not reviewed",
      "adversarial-review-main": "neutral: Skipped by design",
    });
  });

  it("GivenRulesNamingActions_WhenTwoPrsShareACommit_ThenEachReadsItsOwnReview", async () => {
    host.requiredChecks = rules(ACTIONS, ACTIONS);
    const files = [".github/workflows/ci.yml"];
    setPr(7, {}, { files });
    setPr(8, { headRef: "claude/y" }, { files });
    await update(7);
    await report("failed", "failed", "of 7");
    await update(8);
    await report("failed", "failed", "of 8");
    expect(await reviewsOf(7)).toEqual(["failed: security of 7", "failed: adversarial of 7"]);
    expect(await reviewsOf(8)).toEqual(["failed: security of 8", "failed: adversarial of 8"]);
  });

  it("GivenRulesThatCantBeRead_WhenUpdated_ThenNothingHasARequiredNameAndTheNextSweepLooksAgain", async () => {
    const read = host.listRequiredChecks.bind(host);
    host.listRequiredChecks = () => Promise.reject(new Error("502"));
    await update();
    expect(await sweep()).toBe(0);
    expect(host.postedChecks).toEqual([]);
    expect(lines.join()).toContain("branch rules not read");
    host.listRequiredChecks = read;
    expect(await sweep()).toBe(1);
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
  });

  it("GivenReviewsWithNoAnswer_WhenReported_ThenTheChecksFailAndASkipByTheRunPasses", async () => {
    await update();
    await report("not_reviewed", "skipped");
    expect(checks()).toEqual({
      "security-review": "failure: Not reviewed",
      "adversarial-review": "success: Skipped by design",
    });
  });

  it("GivenALostReview_WhenItsAttemptsAreUsed_ThenTheChecksFailSayWhyAndNoSweepStartsIt", async () => {
    await update();
    for (let i = 0; i < 3; i++) {
      later(REVIEW_LOST_AFTER_MS);
      await sweep();
    }
    expect(host.workflowRuns.size).toBe(3);
    expect(checks()).toEqual(both("failure: Not reviewed"));
    expect(why()).toContain("3 runs on this commit ended with no result");
    expect(await sweep()).toBe(0);
  });

  it("GivenALostReviewOfAPrThatIsADraftNow_WhenSwept_ThenItsChecksPassAsADraftsDo", async () => {
    await update();
    later(REVIEW_LOST_AFTER_MS);
    setPr(7, { draft: true });
    expect(await sweep()).toBe(0);
    expect(checks()).toEqual(both("success: Skipped: the PR is a draft"));
    expect((await records()).at(-1)?.status).toBe("lost");
  });

  it("GivenARefusedStart_WhenTheRecordIsGone_ThenTheSweepStartsItFromTheCheck", async () => {
    host.failDispatch = new Error("502");
    await update();
    expect(checks()).toEqual(both("failure: Not reviewed"));
    expect(why()).toContain("couldn't be started");
    host.failDispatch = null;
    await ledger.update(P.id, () => ({ state: { dispatches: [] }, result: null }));
    expect(await sweep()).toBe(1);
    expect(host.workflowRuns.size).toBe(1);
  });

  it.each([
    ["private", { private: true }, true],
    ["without the workflow", {}, false],
  ])(
    "GivenARepo %s_WhenUpdated_ThenTheChecksFailSayingTheReviewCantStart",
    async (_, over, has) => {
      const url = `https://github.com/${REPO}`;
      host.install({ fullName: REPO, defaultBranch: "main", private: false, url, ...over });
      if (!has) host.files.delete(WORKFLOW);
      await update();
      expect(checks()).toEqual(both("failure: Not reviewed"));
      expect(why()).toContain("can't be started");
      expect(await sweep()).toBe(0);
    },
  );
});

describe("caps", () => {
  it("GivenAReviewTheHourlyCapStopped_WhenSweptAfterIt_ThenItStartsWithNoPush", async () => {
    const shas = Array.from({ length: REVIEW_STARTS_PER_PULL_HOUR + 1 }, (_, i) =>
      String(i).repeat(40),
    );
    for (const headSha of shas) {
      setPr(7, { headSha });
      await update();
    }
    const capped = shas.at(-1)!;
    expect(checks(capped)).toEqual(both("failure: Not reviewed"));
    expect(why(capped)).toContain("in the last hour, the most allowed");
    const posts = host.postedChecks.length;
    expect(await sweep()).toBe(0);
    expect(host.postedChecks).toHaveLength(posts);
    later(61 * 60_000);
    expect(await sweep()).toBe(1);
    expect(checks(capped)).toEqual(both("in_progress: Reviewing this commit"));
  });

  it("GivenACappedReviewOfAClosedOrMovedPr_WhenTheCapAllows_ThenNothingStarts", async () => {
    for (let i = 0; i <= REVIEW_STARTS_PER_PULL_HOUR; i++) {
      setPr(7, { headSha: String(i).repeat(40) });
      await update();
    }
    later(61 * 60_000);
    const runs = host.workflowRuns.size;
    // Listed on the capped commit, but pushed meanwhile: the push has its own delivery.
    host.pullRequests.get(7)!.pullRequest.headSha = H2;
    await sweep();
    setPr(7, { state: "closed" });
    await sweep();
    expect(host.workflowRuns.size).toBe(runs);
  });

  it("GivenAWorkflowPrElsewhereOverTheCap_WhenTheCapAllows_ThenItStartsUnderTheMainNames", async () => {
    host.requiredChecks = rules(ACTIONS, ACTIONS);
    for (let i = 0; i <= REVIEW_STARTS_PER_PULL_HOUR; i++) {
      setPr(7, { headSha: String(i).repeat(40) }, { files: [".github/workflows/ci.yml"] });
      await update();
    }
    expect(await sweep()).toBe(0);
    later(61 * 60_000);
    expect(await sweep()).toBe(1);
    expect(Object.keys(checks("6".repeat(40)))).toEqual([
      "security-review-main",
      "adversarial-review-main",
    ]);
    expect(host.workflowRuns.size).toBe(REVIEW_STARTS_PER_PULL_HOUR + 1);
  });

  it("GivenACapStoppedTheReviewAfterAnEdit_WhenTheCapAllows_ThenOnlyTheAdversarialOneRunsAgain", async () => {
    for (let i = 0; i < REVIEW_STARTS_PER_PULL_HOUR; i++) {
      setPr(7, { headSha: String(i).repeat(40) });
      await update();
    }
    await report("passed", "failed");
    const pullRequest = structuredClone(host.pullRequests.get(7)!.pullRequest);
    const edited = { repo: REPO, pullRequest, change: { by: "owner", description: true } };
    await reviews.descriptionEdited(P, edited as unknown as PullRequestEvent);
    expect(await sweep()).toBe(0);
    later(61 * 60_000);
    expect(await sweep()).toBe(1);
    expect((await records()).at(-1)).toMatchObject({ status: "open", reviewers: ["adversarial"] });
    expect(checks(pullRequest.headSha)["security-review"]).toBe("success: Passed");
  });

  it.each([
    ["this repo", "acme/platform", PLATFORM_REVIEW_STARTS_PER_DAY],
    ["a managed project", REPO, REVIEW_STARTS_PER_DAY],
  ])(
    "GivenAFullLedgerIn %s_WhenTheDaysCapIsReached_ThenEveryStartCounted",
    async (_, repo, cap) => {
      expect(cap).toBeLessThan(REVIEW_DISPATCHES_MAX);
      host.install({ fullName: repo, defaultBranch: "main", private: false, url: "https://x.dev" });
      setPr(1);
      await reviews.pullRequestUpdated(P, repo, 1);
      const [first] = await records();
      const yesterday = {
        ...first!,
        status: "done" as const,
        createdAt: "2026-12-30T10:00:00.000Z",
      };
      await ledger.update(P.id, (s) => ({
        state: {
          dispatches: [
            ...Array.from({ length: REVIEW_DISPATCHES_MAX - 1 }, () => ({
              ...yesterday,
              id: crypto.randomUUID(),
              pullNumber: 999,
            })),
            ...s!.dispatches,
          ],
        },
        result: null,
      }));
      for (let n = 2; n <= cap + 3; n++) {
        setPr(n, { headSha: n.toString(16).padStart(40, "0") });
        await reviews.pullRequestUpdated(P, repo, n);
      }
      expect(await records()).toHaveLength(REVIEW_DISPATCHES_MAX);
      expect(host.workflowRuns.size).toBe(cap);
      const last = (cap + 3).toString(16).padStart(40, "0");
      expect(why(last)).toContain(`${cap} reviews started today`);
    },
  );
});

describe("PRs no review looks at", () => {
  const DEPENDABOT = "dependabot[bot]";
  const signed = (author: string, verified = true, committer = "web-flow") => ({
    sha: H1,
    author,
    verified,
    committer,
  });
  const bump = { headRef: "dependabot/npm_and_yarn/zod-4" };

  it.each([
    ["a draft", { draft: true }, {}, "draft"],
    ["docs-only", {}, { files: ["docs/a.md", "README.md"] }, "docs"],
    ["Dependabot's", bump, { author: DEPENDABOT, commits: [signed(DEPENDABOT)] }, "Dependabot"],
  ])("GivenAPrThatIs %s_WhenUpdated_ThenBothChecksPassAndNameIt", async (_, over, shape, said) => {
    setPr(7, over, shape);
    await update();
    expect(host.workflowRuns.size).toBe(0);
    const posted = checks();
    expect(Object.keys(posted)).toEqual(["security-review", "adversarial-review"]);
    for (const text of Object.values(posted)) expect(text).toMatch(/^success: Skipped/);
    expect(why()).toContain(said);
    expect(await sweep()).toBe(0);
  });

  it.each([
    ["by someone else", { author: "mallory", commits: [signed(DEPENDABOT)] }],
    ["with a foreign commit", { author: DEPENDABOT, commits: [signed(DEPENDABOT), signed("x")] }],
    ["with an unsigned commit", { author: DEPENDABOT, commits: [signed(DEPENDABOT, false)] }],
    [
      "with a commit someone else signed as Dependabot",
      { author: DEPENDABOT, commits: [signed(DEPENDABOT, true, "mallory")] },
    ],
  ])("GivenADependabotBranch %s_WhenUpdated_ThenReviewedLikeAnyOther", async (_, shape) => {
    setPr(7, bump, shape);
    expect(await update()).toBe("started: run 1");
    // Also where the rules name Actions, when it changes a workflow.
    host.requiredChecks = rules(ACTIONS, ACTIONS);
    setPr(8, bump, { ...shape, files: [".github/workflows/ci.yml"] });
    expect(await update(8)).toBe("started: run 2");
  });

  it("GivenADraft_WhenMarkedReady_ThenItsPassesBecomeRunningChecks", async () => {
    setPr(7, { draft: true });
    await update();
    setPr(7);
    expect(await update()).toBe("started: run 1");
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
  });

  it("GivenAReadyDeliveryThatWasLost_WhenSwept_ThenTheDraftsPassIsReplaced", async () => {
    setPr(7, { draft: true });
    await update();
    setPr(7);
    expect(await sweep()).toBe(1);
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
  });

  it("GivenAFailedReview_WhenThePrIsTurnedToDraftAndBack_ThenTheFailureStands", async () => {
    await update();
    await report("failed", "passed");
    for (const draft of [true, false]) {
      setPr(7, { draft });
      await update();
      expect(checks()["security-review"]).toBe("failure: Failed: see the findings");
    }
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenChangedPaths_WhenJudgedDocsOnly_ThenAsTheReviewScriptDoes", () => {
    for (const paths of [
      ["docs/a.md"],
      ["README.md", "apps/web/README.md"],
      ["AGENTS.md"],
      ["docs/BUILD-PROMPT.md"],
      ["docs/a.md", "apps/web/src/a.ts"],
      ["apps/web/docs/README.md"],
      [],
    ]) {
      const items = paths.map((path) => ({ path, previousPath: null }));
      expect(docsOnly({ items, complete: true })).toBe(scope.isDocsOnly(paths));
      expect(docsOnly({ items, complete: false })).toBe(false);
    }
    const moved = [{ path: "docs/a.md", previousPath: "scripts/a.mjs" }];
    expect(docsOnly({ items: moved, complete: true })).toBe(false);
  });
});

describe("forks and the owner's labels", () => {
  it("GivenAForksPr_WhenUpdated_ThenItsChecksFailUntilTheOwnersTwoLabels", async () => {
    setPr(7, { fromFork: true, draft: true });
    await update();
    expect(host.workflowRuns.size).toBe(0);
    expect(checks()).toEqual(both("failure: Not reviewed"));
    expect(why()).toContain("fork");
    expect(await label("labeled", "security-accepted", "person")).toContain("only the repo's");
    expect(checks()).toEqual(both("failure: Not reviewed"));
    await label("labeled", "security-accepted");
    expect(checks()).toEqual({
      "security-review": "success: Accepted with security-accepted",
      "adversarial-review": "failure: Not reviewed",
    });
    await label("labeled", "review-accepted");
    expect(checks()["adversarial-review"]).toBe("success: Accepted with review-accepted");
    await label("unlabeled", "review-accepted");
    expect(checks()["adversarial-review"]).toBe("failure: Not reviewed");
    expect(why()).toContain("fork");
    // The labels hold for that commit only.
    setPr(7, { fromFork: true, headSha: H2 });
    await update();
    expect(checks(H2)).toEqual(both("failure: Not reviewed"));
  });

  it("GivenAnyPr_WhenTheOwnerAcceptsAReview_ThenOnlyThatCheckPasses", async () => {
    await update();
    await report("failed");
    await label("labeled", "review-accepted", "person");
    expect(checks()["adversarial-review"]).toContain("failure");
    await label("labeled", "review-accepted");
    expect(checks()).toEqual({
      "security-review": "failure: Failed: see the findings",
      "adversarial-review": "success: Accepted with review-accepted",
    });
    await label("unlabeled", "review-accepted");
    expect(checks()["adversarial-review"]).toBe("failure: Failed: see the findings");
  });
});

describe("the sweep, once the rules start naming the App", () => {
  it("GivenOpenPrsWithNoCheck_WhenSwept_ThenReviewedUpToTheLimitPerSweep", async () => {
    host.requiredChecks = rules(ACTIONS, ACTIONS);
    const total = REVIEW_CATCH_UPS_PER_SWEEP + 2;
    for (let n = 1; n <= total; n++) setPr(n, { headSha: n.toString(16).padStart(40, "0") });
    setPr(7, { state: "merged" });
    expect(await sweep()).toBe(0);
    host.requiredChecks = rules(APP, APP);
    expect(await sweep()).toBe(REVIEW_CATCH_UPS_PER_SWEEP);
    expect(host.workflowRuns.size).toBe(REVIEW_CATCH_UPS_PER_SWEEP);
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(0);
  });

  it("GivenAPrAlreadyReviewedUnderTheMainNames_WhenSwept_ThenItsVerdictIsPostedWithNoNewRun", async () => {
    host.requiredChecks = rules(ACTIONS, ACTIONS);
    setPr(7, {}, { files: [".github/workflows/ci.yml"] });
    await update();
    await report("passed", "failed");
    host.requiredChecks = rules(APP, APP);
    expect(await sweep()).toBe(1);
    expect(checks()).toMatchObject({
      "security-review": "success: Passed",
      "adversarial-review": "failure: Failed: see the findings",
    });
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenAFinishedCheck_WhenItsRecordIsGone_ThenTheSweepStartsNothing", async () => {
    await update();
    await report("failed");
    await ledger.update(P.id, () => ({ state: { dispatches: [] }, result: null }));
    expect(await sweep()).toBe(0);
    // One of the two went missing: still no second review.
    host.postedChecks.pop();
    host.postedChecks.splice(0, 2);
    await sweep();
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenChecksOfTheSameNamesFromAnotherApp_WhenSwept_ThenTheyDontCount", async () => {
    const other = (name: string) => ({
      ...{ name, sourceId: ACTIONS, status: "completed" as const, conclusion: "success" as const },
    });
    host.commitChecks.set(H1, {
      items: [other("security-review"), other("adversarial-review")],
      complete: true,
    });
    expect(await sweep()).toBe(1);
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenAResultThatWasntPosted_WhenSwept_ThenItIsPostedFromTheRecord", async () => {
    await update();
    const post = host.postCheck.bind(host);
    host.postCheck = () => Promise.reject(new Error("502"));
    await report("passed");
    host.postCheck = post;
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
    expect(await sweep()).toBe(1);
    expect(checks()).toEqual(both("success: Passed"));
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenOnePrThatFails_WhenSwept_ThenTheOthersStillGetTheirReviews", async () => {
    setPr(8, { headSha: H2 });
    const read = host.listHeadChecks.bind(host);
    host.listHeadChecks = (repo, sha, names) =>
      sha === H1 ? Promise.reject(new Error("502")) : read(repo, sha, names);
    expect(await sweep()).toBe(1);
    expect(lines.join()).toContain("not caught up");
    expect(checks(H2)).toEqual(both("in_progress: Reviewing this commit"));
  });
});

describe("two PRs on one commit", () => {
  const draft = { draft: true, headRef: "claude/y" };
  const fork = { fromFork: true, headRef: "patch-1" };
  const passed = both("success: Passed");

  it("GivenAFailedReview_WhenADraftOpensOnItsCommit_ThenTheFailureStandsWithNoNewRun", async () => {
    await update();
    await report("failed");
    setPr(8, draft);
    await update(8);
    await sweep();
    expect(checks()).toEqual(both("failure: Failed: see the findings"));
    expect(why()).toContain("adversarial text");
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenARunningReview_WhenADraftOpensOnItsCommit_ThenTheChecksStayRunning", async () => {
    await update();
    setPr(8, draft);
    await update(8);
    expect(await sweep()).toBe(0);
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
  });

  it("GivenAReviewThatCouldntStart_WhenADraftOpensOnItsCommit_ThenNoPass", async () => {
    host.failDispatch = new Error("502");
    await update();
    setPr(8, draft);
    expect(await update(8)).toContain("another open PR");
    expect(checks()).toEqual(both("failure: Not reviewed"));
  });

  it("GivenAListOfOpenPrsCutShort_WhenADraftIsUpdated_ThenNoPass", async () => {
    setPr(7, { draft: true });
    fakeOpenPrs(host).get(REPO)!.complete = false;
    await update();
    expect(host.postedChecks).toEqual([]);
  });

  it("GivenAReviewedCommit_WhenAnotherReadyPrHasIt_ThenTheVerdictIsReused", async () => {
    await update();
    await report("passed", "failed");
    setPr(7, { state: "closed" });
    setPr(8, { headRef: "claude/y" });
    await update(8);
    expect(host.workflowRuns.size).toBe(1);
    expect(checks()["adversarial-review"]).toBe("failure: Failed: see the findings");
    const head = { projectId: P.id, repo: REPO, pr: { number: 8, headSha: H1 } };
    const kept = await reviews.reviewsOn(head);
    expect(kept?.results.map((r) => r.text)).toEqual(["security text", "adversarial text"]);
  });

  it("GivenTwoPrsOnOneCommit_WhenUpdatedAtOnce_ThenOneReviewStartsAndItsVerdictStands", async () => {
    setPr(8, { headRef: "claude/y" });
    await Promise.all([update(7), update(8)]);
    expect(await records()).toHaveLength(1);
    expect(host.workflowRuns.size).toBe(1);
    await report("failed");
    await sweep();
    expect(host.workflowRuns.size).toBe(1);
    expect(checks()).toEqual(both("failure: Failed: see the findings"));
  });

  it("GivenAReusedFailedVerdict_WhenTheReviewedPrMovesOn_ThenTheOtherPrKeepsItsFindings", async () => {
    await update();
    await report("failed");
    setPr(8, { headRef: "claude/y" });
    await update(8);
    setPr(7, { headSha: H2 });
    await update();
    await report("passed");
    expect(await reviewsOf(8)).toEqual(["failed: security text", "failed: adversarial text"]);
    await update(8);
    expect(checks()).toEqual(both("failure: Failed: see the findings"));
    expect(why()).toContain("adversarial text");
    // Back on its first commit, the reviewed PR finds that review again too.
    setPr(7);
    await update();
    expect(await reviewsOf(7)).toEqual(["failed: security text", "failed: adversarial text"]);
  });

  it("GivenTheLastRecordOfACommit_WhenItIsDropped_ThenItsTextGoesToo", async () => {
    await update();
    await report("failed");
    const texts = async () => (await ledger.getReviews(P.id, REPO, H1)).map((r) => r.body);
    expect(await texts()).toEqual(["security text", "adversarial text"]);
    const first = (await records())[0]!;
    const old = Array.from({ length: REVIEW_DISPATCHES_MAX - 1 }, () => ({
      ...first,
      id: crypto.randomUUID(),
      headSha: H2,
      createdAt: "2026-12-30T10:00:00.000Z",
    }));
    await ledger.update(P.id, () => ({ state: { dispatches: [first, ...old] }, result: null }));
    setPr(9, { headSha: "c".repeat(40) });
    await update(9);
    expect(await texts()).toEqual([]);
    expect(await ledger.getReviews(P.id, REPO, 7)).toHaveLength(2); // the PR still has records
  });

  it("GivenAnAcceptanceOnOnePr_WhenTheCheckIsRead_ThenItSaysSoUntilTheLabelGoes", async () => {
    setPr(8, { headRef: "claude/y" });
    await update();
    await report("failed", "passed");
    const reasons = () => [...host.postedChecks].at(-1)!.check.reason;
    await label("labeled", "security-accepted", "owner", 8);
    expect(checks()["security-review"]).toBe("success: Accepted with security-accepted");
    expect(reasons()).toBe("accepted");
    await label("unlabeled", "security-accepted", "owner", 8);
    expect(checks()["security-review"]).toBe("failure: Failed: see the findings");
    expect(reasons()).toBeUndefined();
  });

  it("GivenAPassedReview_WhenAForkOpensOnItsCommit_ThenTheChecksStillPass", async () => {
    await update();
    await report("passed");
    setPr(8, fork);
    await update(8);
    await sweep();
    expect(checks()).toEqual(passed);
  });

  it("GivenACappedReview_WhenAForkOpensOnItsCommit_ThenTheSweepStillStartsIt", async () => {
    for (let i = 0; i <= REVIEW_STARTS_PER_PULL_HOUR; i++) {
      setPr(7, { headSha: String(i).repeat(40) });
      await update();
    }
    const capped = String(REVIEW_STARTS_PER_PULL_HOUR).repeat(40);
    setPr(8, { ...fork, headSha: capped });
    expect(await update(8)).toContain("another open PR");
    later(61 * 60_000);
    await sweep();
    expect(checks(capped)).toEqual(both("in_progress: Reviewing this commit"));
  });

  it("GivenADraftsPass_WhenAForkOpensOnItsCommit_ThenTheForkFailsIt", async () => {
    setPr(7, { draft: true });
    await update();
    setPr(8, fork);
    await update(8);
    expect(checks()).toEqual(both("failure: Not reviewed"));
    await update(7);
    expect(checks()).toEqual(both("failure: Not reviewed"));
  });

  it("GivenARunningReviewAnotherPrShares_WhenItsPrMovesOn_ThenTheSweepReviewsTheCommit", async () => {
    await update();
    setPr(8, { headRef: "claude/y" });
    await update(8);
    setPr(7, { headSha: H2 });
    await update();
    expect(await sweep()).toBe(1);
    expect(checks()).toEqual(both("in_progress: Reviewing this commit"));
    expect((await records()).at(-1)).toMatchObject({ pullNumber: 8, status: "open" });
  });

  it("GivenALostReviewOfAPrThatMovedOn_WhenSwept_ThenTheOtherPrsCommitIsReviewed", async () => {
    await update();
    setPr(8, { headRef: "claude/y" });
    setPr(7, { headSha: H2 });
    later(REVIEW_LOST_AFTER_MS);
    await sweep();
    await sweep();
    const onH1 = (await records()).filter((d) => d.headSha === H1);
    expect(onH1.at(-1)).toMatchObject({ pullNumber: 8, status: "open" });
  });

  it("GivenACapAfterAnEdit_WhenAnotherPrOnTheCommitIsSweptFirst_ThenTheRepeatStillRuns", async () => {
    for (let i = 0; i < REVIEW_STARTS_PER_PULL_HOUR; i++) {
      setPr(7, { headSha: String(i).repeat(40) });
      await update();
    }
    await report("passed", "failed");
    const pullRequest = structuredClone(host.pullRequests.get(7)!.pullRequest);
    const edited = { repo: REPO, pullRequest, change: { by: "owner", description: true } };
    await reviews.descriptionEdited(P, edited as unknown as PullRequestEvent);
    const { headSha } = pullRequest;
    setPr(8, { headSha, headRef: "claude/y" });
    setPr(7, { headSha });
    later(61 * 60_000);
    await sweep();
    expect((await records()).at(-1)).toMatchObject({ pullNumber: 7, status: "open" });
  });

  it("GivenAnAcceptanceRemovedFromAFork_WhenAnotherPrDecides_ThenThePassIsGone", async () => {
    host.failDispatch = new Error("502");
    await update();
    setPr(8, fork);
    await label("labeled", "review-accepted", "owner", 8);
    expect(checks()["adversarial-review"]).toBe("success: Accepted with review-accepted");
    await label("unlabeled", "review-accepted", "owner", 8);
    expect(checks()["adversarial-review"]).toBe("failure: Not reviewed");
  });

  it("GivenAnAcceptedReview_WhenAnotherPrOnTheCommitIsUpdated_ThenTheAcceptanceStands", async () => {
    await update();
    await report("failed", "passed");
    await label("labeled", "security-accepted");
    setPr(8, draft);
    await update(8);
    expect(checks()["security-review"]).toBe("success: Accepted with security-accepted");
  });
});

describe("the sweep's limits", () => {
  it("GivenOneFinishedCheckAndNoRecord_WhenSwept_ThenTheMissingOneFailsAndTheOtherStays", async () => {
    await update();
    await report("passed");
    await ledger.update(P.id, () => ({ state: { dispatches: [] }, result: null }));
    const lost = host.postedChecks.findLastIndex((c) => c.check.name === "adversarial-review");
    host.postedChecks.splice(0, host.postedChecks.length, host.postedChecks[lost - 1]!);
    expect(await sweep()).toBe(1);
    expect(checks()).toEqual({
      "security-review": "success: Passed",
      "adversarial-review": "failure: Not reviewed",
    });
    expect(why()).toContain("Push to try again");
    expect(host.workflowRuns.size).toBe(1);
    expect(await sweep()).toBe(0);
  });

  it("GivenADraftsPassBehindAFullSweep_WhenSwept_ThenItIsReplacedAllTheSame", async () => {
    const readied = REVIEW_CATCH_UPS_PER_SWEEP + 1;
    const sha = "c".repeat(40);
    setPr(7, { state: "merged" });
    setPr(readied, { draft: true, headSha: sha });
    await update(readied);
    fakeOpenPrs(host).delete(REPO);
    for (let n = 1; n <= readied; n++) {
      setPr(n, { headSha: n === readied ? sha : n.toString(16).padStart(40, "0") });
    }
    expect(await sweep()).toBe(readied);
    expect(checks(sha)).toEqual(both("in_progress: Reviewing this commit"));
  });
});
