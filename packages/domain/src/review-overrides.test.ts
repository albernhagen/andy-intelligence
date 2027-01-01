import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryCodeHost,
  InMemoryReviewDispatchLedger,
  REVIEW_MAIN_CHECKS,
  type ChangedFile,
  type PullRequest,
  type PullRequestChange,
  type PullRequestEvent,
  type ReviewDispatch,
  type ReviewDispatchVerdict,
  type ReviewerRole,
} from "@andy/contracts";
import { REVIEW_STARTS_PER_PULL_HOUR } from "./review-caps";
import { REVIEW_LOST_AFTER_MS, ReviewDispatches } from "./review-dispatch";

// AI-1519 (ADR-0759): what changes the result of a review from the default branch after it ran.

const REPO = "acme/app";
const P = { id: "ai" };
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const ACCEPT = "review-accepted";

const failedBody = (sha: string, severities: readonly string[]) =>
  [
    "<!-- adversarial-review -->",
    `<!-- reviewed-sha: ${sha} -->`,
    "### ❌ Adversarial review: findings",
    "| Severity | Finding | Where | Failing scenario | Fix |",
    ...severities.map((s, i) => `| ${s} | Finding ${i} | \`a.ts\` | breaks | fix |`),
  ].join("\n");

let host: InMemoryCodeHost;
let ledger: InMemoryReviewDispatchLedger;
let reviews: ReviewDispatches;
let at: Date;

const tick = (ms = 60_000) => (at = new Date(at.getTime() + ms));
const setPr = (over: Partial<PullRequest> = {}, files = [".github/workflows/ci.yml"]) =>
  host.pullRequests.set(7, {
    pullRequest: {
      number: 7,
      state: "open",
      draft: false,
      title: "t",
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: "claude/x",
      headSha: H1,
      baseRef: "main",
      url: `https://github.com/${REPO}/pull/7`,
      labels: [],
      ...over,
    },
    files: { items: files.map((path) => ({ path }) as ChangedFile), complete: true },
    checks: { items: [], complete: true },
    commits: { items: [], complete: true },
  });
const pr = () => host.pullRequests.get(7)!.pullRequest;
const event = (action: string, change: Partial<PullRequestChange> = {}): PullRequestEvent => ({
  kind: "pull_request",
  deliveryId: crypto.randomUUID(),
  projectId: P.id,
  repo: REPO,
  action,
  receivedAt: at.toISOString(),
  pullRequest: structuredClone(pr()),
  change: {
    by: "owner",
    at: at.toISOString(),
    label: null,
    description: false,
    labels: [...(pr().labels ?? [])],
    ...change,
  },
});
/** The label is put on or taken off the PR; resolves to that delivery, not yet handled. */
const label = (action: "labeled" | "unlabeled", name: string, by: PullRequestChange["by"]) => {
  tick();
  const others = (pr().labels ?? []).filter((l) => l !== name);
  pr().labels = action === "labeled" ? [...others, name] : others;
  return event(action, { by, label: name });
};
const changed = (e: PullRequestEvent) => reviews.overrides.pullRequestChanged(P, e);
const add = (name = ACCEPT, by: PullRequestChange["by"] = "owner") =>
  changed(label("labeled", name, by));
const remove = (name = ACCEPT, by: PullRequestChange["by"] = "owner") =>
  changed(label("unlabeled", name, by));
const push = async (headSha: string) => {
  tick();
  pr().headSha = headSha;
  const out = await changed(event("synchronize", { by: "bot" }));
  await reviews.pullRequestUpdated(P, REPO, 7);
  return out;
};
const edit = (change: Partial<PullRequestChange> = {}) => {
  tick();
  return reviews.descriptionEdited(P, event("edited", { description: true, ...change }));
};

const records = async () => (await ledger.get(P.id))?.dispatches ?? [];
const last = async (): Promise<ReviewDispatch> => (await records()).at(-1)!;
const report = async (
  adversarial: ReviewDispatchVerdict,
  severities: readonly string[] = ["should-fix"],
  security: ReviewDispatchVerdict = "passed",
) => {
  const d = await last();
  return reviews.report(P.id, REPO, d.id, d.runId!, {
    headSha: d.headSha,
    results: [
      { role: "security", verdict: security, body: `security on ${d.headSha}` },
      {
        role: "adversarial",
        verdict: adversarial,
        body: adversarial === "failed" ? failedBody(d.headSha, severities) : "fine now",
      },
    ],
  });
};
const reviewed = async (...args: Parameters<typeof report>) => {
  await reviews.pullRequestUpdated(P, REPO, 7);
  await report(...args);
};
const posts = (role: ReviewerRole, sha = H1) =>
  host.postedChecks
    .filter((c) => c.sha === sha && c.check.name === REVIEW_MAIN_CHECKS[role])
    .map((c) => c.check);
const check = (role: ReviewerRole = "adversarial", sha = H1) => {
  const c = posts(role, sha).at(-1);
  return c && `${c.conclusion ?? c.status}: ${c.title}`;
};
const FAILED = "failure: Failed: see the findings";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  host.files.set(".github/workflows/review-dispatch.yml", "name: Review from main\n");
  ledger = new InMemoryReviewDispatchLedger();
  at = new Date("2026-12-31T10:00:00.000Z");
  reviews = new ReviewDispatches({ ledger, codeHost: host, now: () => at });
  setPr();
});

describe("accepted labels", () => {
  it.each([
    ["adversarial", ACCEPT],
    ["security", "security-accepted"],
  ] as const)(
    "GivenAFailed %s review_WhenTheOwnerAcceptsIt_ThenOnlyThatCheckPassesAndNoRunStarts",
    async (role, name) => {
      await reviewed("failed", ["blocker"], "failed");
      expect(await add(name)).toBe(`accepted: ${role}`);
      expect(check(role)).toBe(`success: Accepted with ${name}`);
      expect(check(role === "security" ? "adversarial" : "security")).toBe(FAILED);
      expect(posts(role).at(-1)?.summary).toContain(H1); // the findings stay readable
      expect(host.workflowRuns.size).toBe(1);
      // The merge check still reads the verdict: a workflow edit waits for Andy.
      expect(await reviews.passedOn(P.id, REPO, pr())).toBe(false);
    },
  );

  it.each(["person", "bot"] as const)(
    "GivenAFailedReview_WhenA%sAddsTheLabel_ThenTheCheckStays",
    async (by) => {
      await reviewed("failed");
      const before = host.postedChecks.length;
      expect(await add(ACCEPT, by)).toContain("only the repo's owner");
      expect(host.postedChecks).toHaveLength(before);
    },
  );

  it.each(["owner", "person", "bot"] as const)(
    "GivenAnAcceptedReview_WhenA%sRemovesTheLabel_ThenTheStoredVerdictIsBack",
    async (by) => {
      await reviewed("failed");
      await add();
      expect(await remove(ACCEPT, by)).toBe("restored: adversarial");
      expect(check()).toBe(FAILED);
      expect(posts("adversarial").at(-1)?.summary).toContain("Finding 0");
    },
  );

  it("GivenNoReviewYet_WhenAcceptedAndWithdrawn_ThenPassedAndThenNotReviewed", async () => {
    expect(await add()).toBe("accepted: adversarial");
    expect(check()).toContain("success");
    await remove();
    expect(check()).toBe("neutral: Not reviewed");
  });

  it("GivenAnAcceptanceWhileTheReviewRuns_WhenItFails_ThenTheVerdictIsKeptAndTheCheckStaysPassed", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    await add();
    await report("failed");
    expect((await last()).results).toContainEqual({ role: "adversarial", verdict: "failed" });
    expect(check()).toBe(`success: Accepted with ${ACCEPT}`);
    await remove();
    expect(check()).toBe(FAILED);
  });

  it("GivenAnAcceptedRunningReview_WhenWithdrawn_ThenTheCheckRunsAgain", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    await add();
    await remove();
    expect(check()).toBe("in_progress: Reviewing this commit");
  });

  it("GivenAnAcceptanceSavedWhileAResultIsPosted_WhenBothFinish_ThenTheCheckIsPassed", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    const post = host.postCheck.bind(host);
    let raced = false;
    host.postCheck = async (repo, sha, c) => {
      if (!raced && c.conclusion === "failure") {
        raced = true;
        await add(); // lands before the failure does
      }
      return post(repo, sha, c);
    };
    await report("failed");
    expect(raced).toBe(true);
    expect(check()).toBe(`success: Accepted with ${ACCEPT}`);
  });

  it("GivenAnAcceptedCommit_WhenItsRunIsLostForGood_ThenTheCheckStaysPassed", async () => {
    await reviews.pullRequestUpdated(P, REPO, 7);
    await add();
    for (let i = 0; i < 3; i++) {
      tick(REVIEW_LOST_AFTER_MS);
      await reviews.sweep(P.id);
    }
    expect((await last()).status).toBe("lost");
    expect(check()).toContain("success");
  });

  it("GivenDeliveriesInAnyOrderOrTwice_WhenHandled_ThenTheNewestChangeWinsOnce", async () => {
    await reviewed("failed");
    const added = label("labeled", ACCEPT, "owner");
    await changed(added);
    const posted = host.postedChecks.length;
    expect(await changed(added)).toContain("already accepted");
    expect(host.postedChecks).toHaveLength(posted);
    // The owner withdraws; a workflow puts the label back before the late first delivery.
    const removed = label("unlabeled", ACCEPT, "owner");
    const again = label("labeled", ACCEPT, "bot");
    await changed(removed);
    await changed(again);
    expect(await changed(removed)).toContain("nothing was accepted");
    expect(await changed(added)).toContain("removed since");
    expect(check()).toBe(FAILED);
  });

  it("GivenALabelForAnOlderCommitOrAnotherPr_WhenDelivered_ThenNothingIsAccepted", async () => {
    await reviewed("failed");
    const late = label("labeled", ACCEPT, "owner");
    pr().headSha = H2;
    expect(await changed(late)).toContain("newer commit");
    setPr({ labels: [ACCEPT] }, ["apps/web/a.tsx"]);
    expect(await changed(event("labeled", { label: ACCEPT }))).toContain(
      "isn't reviewed from main",
    );
    setPr({ labels: [ACCEPT], fromFork: true });
    expect(await changed(event("labeled", { label: ACCEPT }))).toContain("fork");
    setPr({ labels: [] });
    expect(await changed(event("labeled", { label: ACCEPT }))).toContain("label is gone");
    expect((await ledger.get(P.id))?.overrides).toBeUndefined();
  });

  it("GivenAPrNeverReviewedFromMain_WhenALabelGoes_ThenNothingIsWritten", async () => {
    expect(await remove()).toContain("no review from main");
    expect(await ledger.get(P.id)).toBeNull();
  });
});

describe("a push", () => {
  it("GivenAllThreeLabels_WhenPushed_ThenTheyGoAndTheNewCommitIsReviewed", async () => {
    await reviewed("failed");
    await add();
    pr().labels = ["security-accepted", ACCEPT, "review-deferred", "keep"];
    expect(await push(H2)).toContain("labels removed");
    expect(pr().labels).toEqual(["keep"]);
    expect(await last()).toMatchObject({ headSha: H2, status: "open" });
    await report("failed");
    expect(check("adversarial", H2)).toBe(FAILED);
  });

  it("GivenAnAcceptedCommit_WhenPushedAwayAndBack_ThenTheAcceptanceIsGone", async () => {
    await reviewed("failed");
    await add();
    await push(H2);
    expect(check()).toBe(FAILED);
    await push(H1);
    expect(check()).toBe(FAILED);
    expect((await ledger.get(P.id))?.overrides).toEqual([]);
  });

  it("GivenTheOwnerAcceptsTheNewCommit_WhenItsPushIsHandledLate_ThenLabelAndAcceptanceStay", async () => {
    await reviewed("failed");
    pr().labels = [ACCEPT];
    tick();
    pr().headSha = H2;
    const pushed = event("synchronize", { by: "bot" });
    await add();
    expect(await changed(pushed)).toBeNull();
    expect(pr().labels).toEqual([ACCEPT]);
    expect(check("adversarial", H2)).toContain("success");
  });

  it("GivenAPrItsOwnReviewsCover_WhenPushed_ThenItsLabelsAreLeftToThem", async () => {
    setPr({ labels: [ACCEPT] }, ["apps/web/a.tsx"]);
    await push(H2);
    expect(pr().labels).toEqual([ACCEPT]);
  });
});

describe("moved findings", () => {
  const moved = (tickets: string[] = ["AI-9"]) =>
    reviews.overrides.findingsMoved(P.id, REPO, pr(), tickets);

  it("GivenOnlySmallFindings_WhenTheirTicketsAreFiled_ThenTheAdversarialCheckPasses", async () => {
    await reviewed("failed", ["should-fix", "question"]);
    expect(await reviews.overrides.leftoversOn(P.id, REPO, pr())).toMatchObject({
      security: `security on ${H1}`,
    });
    expect(await moved(["AI-9", "AI-10"])).toBe(true);
    expect(check()).toBe("success: Findings moved to AI-9, AI-10");
    expect(await reviews.passedOn(P.id, REPO, pr())).toBe(false);
    expect(await moved()).toBe(false); // once per commit
    await push(H2);
    expect(check()).toBe(FAILED);
  });

  it.each([
    ["a blocker", ["blocker", "should-fix"], "passed"],
    ["four findings", ["should-fix", "should-fix", "question", "question"], "passed"],
    ["no should-fix", ["question"], "passed"],
    ["a failed security review", ["should-fix"], "failed"],
  ] as const)("Given%s_WhenTicketsAreFiled_ThenTheCheckStaysFailed", async (_, found, security) => {
    await reviewed("failed", found, security);
    expect(await moved()).toBe(false);
    expect(check()).toBe(FAILED);
  });

  it("GivenASecondReviewFindsABlocker_WhenTicketsAreFiledAsItSettles_ThenTheCheckStaysFailed", async () => {
    await reviewed("failed", ["should-fix"]);
    await edit();
    const post = host.postCheck.bind(host);
    const keep = ledger.putReviews.bind(ledger);
    const tries: boolean[] = [];
    ledger.putReviews = async (...args) => {
      tries.push(await moved());
      await keep(...args);
      tries.push(await moved());
    };
    host.postCheck = async (...args) => {
      tries.push(await moved());
      return post(...args);
    };
    await report("failed", ["blocker"]);
    // Each review's text is kept twice, by PR and by commit, then the check is posted.
    expect(tries).toEqual([false, false, false, false, false]);
    expect(check()).toBe(FAILED);
  });

  it.each(["owner", "person", "bot"] as const)(
    "GivenNoRecordOfAMove_WhenA%sAddsReviewDeferred_ThenTheCheckStays",
    async (by) => {
      await reviewed("failed");
      const before = host.postedChecks.length;
      expect(await add("review-deferred", by)).toBeNull();
      expect(host.postedChecks).toHaveLength(before);
    },
  );
});

describe("a description edit", () => {
  it("GivenAFailedReview_WhenAPersonEditsTheDescription_ThenOnlyThatReviewRunsAgain", async () => {
    await reviewed("failed");
    expect(await edit({ by: "person" })).toBe("started: run 2");
    const d = await last();
    expect(d).toMatchObject({ headSha: H1, attempt: 2, reviewers: ["adversarial"] });
    const view = await reviews.read(P.id, REPO, d.id, "2");
    expect(view).toMatchObject({ reviewers: ["adversarial"] });
    expect(check()).toBe(FAILED); // while it runs, with a link to the run
    expect(posts("adversarial").at(-1)?.detailsUrl).toContain("/runs/2");
    const security = posts("security").length;
    // Whatever is posted for the security review, its first verdict stays.
    await report("passed", [], "skipped");
    expect(check()).toBe("success: Passed");
    expect(posts("security")).toHaveLength(security);
    expect(await reviews.passedOn(P.id, REPO, pr())).toBe(true);
  });

  it("GivenEditsAfterEachFailure_WhenThreeReviewsFailed_ThenNoFourthStarts", async () => {
    await reviewed("failed");
    for (const run of [2, 3]) {
      expect(await edit()).toBe(`started: run ${run}`);
      expect(await edit()).toContain("no failed review"); // one is running
      await report("failed");
      expect(check()).toBe(FAILED);
    }
    expect(await edit()).toContain("used all their attempts");
    expect(host.workflowRuns.size).toBe(3);
  });

  it.each([
    ["a bot's edit", { by: "bot" }, "a bot's edit"],
    ["only a new title", { description: false }, "description is the same"],
  ] as const)("Given%s_WhenDelivered_ThenNoReviewStarts", async (_, change, why) => {
    await reviewed("failed");
    expect(await edit(change)).toContain(why);
    expect(host.workflowRuns.size).toBe(1);
  });

  it("GivenAPassedAcceptedMovedOrOlderReview_WhenEdited_ThenNoReviewStarts", async () => {
    await reviewed("passed");
    expect(await edit()).toContain("no failed review");
    await push(H2);
    await report("failed");
    await add();
    expect(await edit()).toContain("no failed review");
    await remove();
    await reviews.overrides.findingsMoved(P.id, REPO, pr(), ["AI-9"]);
    expect(await edit()).toContain("no failed review");
    const late = event("edited", { description: true });
    await push("c".repeat(40));
    await report("failed");
    expect(await reviews.descriptionEdited(P, late)).toContain("no failed review");
    pr().draft = true;
    expect(await edit()).toContain("draft");
    expect(host.workflowRuns.size).toBe(3);
  });

  const neverNeutral = () =>
    expect(posts("adversarial").every((c) => c.conclusion !== "neutral")).toBe(true);

  it("GivenThePrsHourlyCap_WhenEdited_ThenTheCheckStaysFailedAndSaysWhy", async () => {
    await reviewed("failed");
    const first = await last();
    await ledger.update(P.id, (s) => ({
      state: {
        dispatches: [
          ...Array.from({ length: REVIEW_STARTS_PER_PULL_HOUR }, () => ({
            ...first,
            id: crypto.randomUUID(),
            headSha: H2,
          })),
          ...s!.dispatches,
        ],
      },
      result: null,
    }));
    expect(await edit()).toContain("over a cap");
    expect(check()).toBe(FAILED);
    expect(posts("adversarial").at(-1)?.summary).toContain("in the last hour, the most allowed");
    neverNeutral();
  });

  it("GivenTheHostRefusesTheStart_WhenEditedAndSwept_ThenItStaysFailedAndIsTriedAgainWithinTheAttempts", async () => {
    await reviewed("failed");
    host.failDispatch = new Error("502");
    expect(await edit()).toContain("couldn't be started");
    expect(check()).toBe(FAILED);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(await last()).toMatchObject({ attempt: 3, reviewers: ["adversarial"] });
    host.failDispatch = null;
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
    expect(check()).toBe(FAILED);
    neverNeutral();
  });

  it.each(["lost", "not reviewed", "superseded"])(
    "GivenASecondReviewThatEnds%s_WhenSettled_ThenTheFirstVerdictStands",
    async (how) => {
      await reviewed("failed");
      await edit();
      if (how === "not reviewed") await report("not_reviewed");
      if (how === "superseded") await push(H2);
      for (let i = 0; how === "lost" && i < 2; i++) {
        tick(REVIEW_LOST_AFTER_MS);
        await reviews.sweep(P.id);
      }
      expect(check()).toBe(FAILED);
      expect(posts("adversarial").at(-1)?.summary).toContain("Finding 0");
      neverNeutral();
      if (how === "not reviewed") {
        expect((await last()).results).toEqual([
          { role: "security", verdict: "passed" },
          { role: "adversarial", verdict: "failed" },
        ]);
        expect(await edit()).toBe("started: run 3");
      }
    },
  );

  it("GivenALostSecondReviewAcceptedMeanwhile_WhenSwept_ThenItIsGivenUp", async () => {
    await reviewed("failed");
    await edit();
    await add();
    tick(REVIEW_LOST_AFTER_MS);
    expect(await reviews.sweep(P.id)).toEqual({ lost: 1, restarted: 0 });
    expect(await reviews.sweep(P.id)).toEqual({ lost: 0, restarted: 0 });
    expect(check()).toContain("success");
  });

  it("GivenASecondReviewWithNoAnswer_WhenReadersLook_ThenTheFirstReviewAndItsCommentStand", async () => {
    const look = () =>
      reviews.reviewsOn({ projectId: P.id, repo: REPO, pr: { number: 7, headSha: H1 } });
    await reviewed("failed");
    const first = await look();
    expect(first).toMatchObject({ status: "done" });
    const comments = structuredClone(host.prComments.get(7));
    expect(comments).toHaveLength(2);

    await edit();
    expect(await look()).toMatchObject({ status: "open", results: [] });
    await report("not_reviewed");
    expect((await look())!.results).toEqual(first!.results);
    expect(host.prComments.get(7)).toEqual(comments);

    // Lost: its record never gets a result.
    await edit();
    for (let n = 0; n < 4; n++) {
      tick(REVIEW_LOST_AFTER_MS);
      await reviews.sweep(P.id);
    }
    expect((await last()).status).not.toBe("open");
    expect((await look())!.results).toEqual(first!.results);
  });
});
