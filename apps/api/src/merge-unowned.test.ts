import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryWorkTracker,
  REVIEW_BOT_LOGIN,
  fakeOpenPrs,
  fakeSupersession,
  type HeadCheck,
  type MergeMode,
  type PullRequest,
} from "@andy/contracts";
import { DEPENDABOT_LOGIN, MergeQueue, ownerTicket } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { PullRequestMerger } from "./merge";
import {
  UNOWNED_MERGE_CAPPED,
  UNOWNED_MERGE_DAILY_CAP,
  UnownedMergeCap,
  offerDecision,
} from "./merge-unowned";

/**
 * AI-992 (ADR-0485): a PR no ticket names, once its owner ticket waits in Ready for review, joins
 * the merge queue under the project's merge mode, with ADR-0116's rules for a bot merge.
 */

const REPO = "albernhagen/andy-intelligence";
const HEAD = "a".repeat(40);
const BRANCH = "dependabot/npm_and_yarn/zod-3.24.0";
const URL = `https://github.com/${REPO}/pull/7`;

const REVIEWER = "15368";
const REVIEWS = ["adversarial-review", "security-review"];

const passed = (name: string, sourceId: string | null = null): HeadCheck => ({
  name,
  status: "completed",
  conclusion: "success",
  sourceId,
});

const patch = (from: string, to: string) => ({
  path: "package.json",
  previousPath: null,
  patch: `@@ -1,3 +1,3 @@\n-    "zod": "${from}",\n+    "zod": "${to}",`,
});

async function setup(mode: MergeMode | null = "all-clean", to = "^3.24.0") {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const tracker = new InMemoryWorkTracker();
  const host = new InMemoryCodeHost([
    { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
  ]);
  await tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  await tracker.updateProject("ai", { mergeMode: mode });
  const listed = {
    number: 7,
    url: URL,
    draft: false,
    fromFork: false,
    headRef: BRANCH,
    headSha: HEAD,
    bodyFirstLine: "Bumps zod.",
    title: "Bump zod",
    author: DEPENDABOT_LOGIN,
    authorKind: "bot" as const,
    createdAt: "2026-12-20T00:00:00.000Z",
  };
  fakeOpenPrs(host).set(REPO, { items: [listed], complete: true });
  const pullRequest: PullRequest = {
    number: 7,
    state: "open",
    draft: false,
    title: "Bump zod",
    bodyFirstLine: "Bumps zod.",
    fromFork: false,
    intoDefaultBranch: true,
    headRef: BRANCH,
    headSha: HEAD,
    baseRef: "main",
    url: URL,
    labels: [],
  };
  host.requiredChecks = [
    { name: "ci", sourceId: null },
    ...REVIEWS.map((name) => ({ name, sourceId: REVIEWER })),
  ];
  const pr = {
    pullRequest,
    files: {
      items: [
        { path: "package.json", previousPath: null },
        { path: "pnpm-lock.yaml", previousPath: null },
      ],
      complete: true,
    },
    checks: {
      items: [
        passed("ci"),
        passed("ui-screenshots"),
        ...REVIEWS.map((name) => passed(name, REVIEWER)),
      ],
      complete: true,
    },
    commits: { items: [{ sha: HEAD, author: DEPENDABOT_LOGIN, verified: true }], complete: true },
  };
  host.pullRequests.set(7, pr);
  fakeSupersession(host).patches.set(7, {
    items: [patch("^3.22.0", to), { path: "pnpm-lock.yaml", previousPath: null, patch: null }],
    complete: true,
  });
  // The owner ticket the unowned PR sweep files (AI-990): linked, in Ready for review.
  const owner = await tracker.createTicket("ai", ownerTicket(REPO, listed, "bot"), "system");
  await tracker.linkPullRequest("ai", owner.id, { number: 7, url: URL, state: "open" }, "system");
  await tracker.updateTicket(
    "ai",
    owner.id,
    { stage: { to: "ready_for_review", forced: true, reason: "owns PR #7" } },
    "system",
  );
  const queue = new MergeQueue(new InMemoryMergeQueueStore(), host, () => new Date());
  const merger = new PullRequestMerger(tracker, host, null, () => new Date(), queue);
  const project = (await tracker.getProject("ai"))!;
  const offer = () => merger.offer(project, REPO, 7);
  return { tracker, host, pr, owner, merger, offer };
}

describe("PullRequestMerger: clean unowned PRs merge by the merge mode (AI-992)", () => {
  it("GivenACleanDependabotNpmMinorUnderAllClean_WhenOffered_ThenTheQueueMergesItAndRecordsItOnItsOwner", async () => {
    const t = await setup();
    expect((await t.offer()).result).toBe("merged");
    expect(t.host.merges).toEqual([{ fullName: REPO, number: 7, sha: HEAD }]);
    const events = await t.tracker.listEvents("ai", t.owner.id);
    expect(events.some((e) => e.kind === "comment" && e.body?.includes("merged PR #7"))).toBe(true);
  });

  it("GivenLowRisk_WhenACleanDependabotNpmMinorIsOffered_ThenItMergesDespiteTheManifestRows", async () => {
    // ADR-0561 (AI-1159): package.json and the lockfile don't hold a Dependabot npm-class PR.
    const t = await setup("low-risk");
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toEqual([]);
    expect((await t.offer()).result).toBe("merged");
  });

  it("GivenLowRisk_WhenTheDependabotPrAlsoChangesNpmrc_ThenTheHighRiskListStillHoldsIt", async () => {
    const t = await setup("low-risk");
    t.pr.files.items.push({ path: ".npmrc", previousPath: null });
    fakeSupersession(t.host).patches.set(7, {
      items: [patch("^3.22.0", "^3.24.0"), { path: ".npmrc", previousPath: null, patch: null }],
      complete: true,
    });
    const judged = await t.merger.judge("ai", REPO, 7);
    expect(judged?.reasons).toEqual(["high_risk_path", "bot_merge_class"]);
  });

  it("GivenLowRisk_WhenADependabotMajorIsOffered_ThenTheManifestRowsStillHoldIt", async () => {
    const t = await setup("low-risk", "^4.0.0");
    expect((await t.offer()).result).toBe("not_clean");
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toEqual([
      "high_risk_path",
      "bot_merge_class",
    ]);
  });

  it.each([null, "manual"] as const)(
    "GivenMergeMode %s_WhenACleanUnownedPrIsOffered_ThenNothingMergesWithoutAndy",
    async (mode) => {
      const t = await setup(mode);
      expect((await t.offer()).result).toBe("skipped");
      expect(t.host.merges).toEqual([]);
    },
  );

  it("GivenACleanUnownedPrOnOwnerMergeFiles_WhenOffered_ThenItWaitsForAndyNamingThem", async () => {
    const t = await setup();
    t.pr.files.items.push({ path: ".github/workflows/ci.yml", previousPath: null });
    expect(await t.offer()).toEqual({
      result: "andys_merge",
      ownerMergeFiles: [".github/workflows/ci.yml"],
    });
    expect(t.host.merges).toEqual([]);
  });

  it("GivenADependabotMajor_WhenOffered_ThenItWaitsForAndyAndHisMergeButtonMergesIt", async () => {
    const t = await setup("all-clean", "^4.0.0");
    expect((await t.offer()).result).toBe("not_clean");
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toEqual(["bot_merge_class"]);
    const res = await t.merger.merge({ projectId: "ai", repo: REPO, number: 7 }, "user:andy", {
      ownerApproval: true,
    });
    expect(res).toMatchObject({ merged: true, ticket: t.owner.key });
  });

  it.each(["all-clean", "low-risk"] as const)(
    "GivenACleanDocsPrAutopilotSentUnder %s_WhenOfferedOrAskedFor_ThenOnlyAndysMergeButtonMergesIt",
    async (mode) => {
      // AI-1415 (ADR-0709): the App's own signed commits, every check green, docs only.
      const t = await setup(mode);
      const app = "andy-intelligence[bot]";
      const headRef = "docs/ai-autopilot-20261230120000-abc123";
      t.pr.pullRequest.headRef = headRef;
      t.pr.files.items = [{ path: "docs/architecture/data.md", previousPath: null }];
      t.pr.commits.items = [{ sha: HEAD, author: app, verified: true }];
      const [listed] = fakeOpenPrs(t.host).get(REPO)!.items;
      Object.assign(listed!, { headRef, author: app, authorKind: "app" });

      expect((await t.offer()).result).toBe("not_clean");
      const ask = { projectId: "ai", repo: REPO, number: 7 };
      expect(await t.merger.merge(ask, "user:andy")).toMatchObject({
        merged: false,
        reasons: expect.arrayContaining(["bot_merge_class"]) as unknown,
      });
      expect(t.host.merges).toEqual([]);
      const his = await t.merger.merge(ask, "user:andy", { ownerApproval: true });
      expect(his).toMatchObject({ merged: true });
    },
  );

  it("GivenACheckOutsideTheRequiredOnesFailed_WhenOffered_ThenItIsNotMerged", async () => {
    const t = await setup();
    t.pr.checks.items[1] = { ...passed("ui-screenshots"), conclusion: "failure" };
    expect((await t.offer()).result).toBe("not_clean");
    expect(t.host.merges).toEqual([]);
  });

  it("GivenAnInfraPrWhosePlanWaitsOrWasRefused_WhenOffered_ThenItIsAndysToMerge", async () => {
    // AI-1451 (ADR-0720): the plan never keeps the PR off his merge card, nor merges it for him.
    const waiting = { ...passed("plan-approval"), status: "queued" as const, conclusion: null };
    const refused = { ...passed("plan"), conclusion: "failure" as const };
    for (const plans of [[waiting], [passed("plan-approval"), refused]]) {
      const t = await setup();
      const path = "infra/control-plane/main.tf";
      t.pr.checks.items.push(...plans);
      expect((await t.offer()).result).toBe("not_clean");
      t.pr.files.items.push({ path, previousPath: null });
      expect(await t.offer()).toEqual({ result: "andys_merge", ownerMergeFiles: [path] });
      expect(t.host.merges).toEqual([]);
    }
  });

  it("GivenSomeoneElsesCommitOnTheBotsBranch_WhenOffered_ThenItIsNotMerged", async () => {
    const t = await setup();
    t.pr.commits.items.push({ sha: "b".repeat(40), author: "someone", verified: true });
    expect((await t.offer()).result).toBe("not_clean");
    expect(t.host.merges).toEqual([]);
  });

  it("GivenNoOwnerTicketInReview_WhenOffered_ThenItIsSkippedAsBefore", async () => {
    const t = await setup();
    await t.tracker.updateTicket(
      "ai",
      t.owner.id,
      { stage: { to: "backlog", forced: true, reason: "test" } },
      "system",
    );
    expect((await t.offer()).result).toBe("skipped");
    expect(t.host.merges).toEqual([]);
  });

  it("GivenTenAutomaticUnownedMergesToday_WhenAnotherIsOffered_ThenItIsCappedAndAndysMergeStillWorks", async () => {
    const t = await setup();
    for (let i = 0; i < UNOWNED_MERGE_DAILY_CAP; i++) {
      expect((await t.offer()).result).toBe("merged");
      t.pr.pullRequest.state = "open";
    }
    expect((await t.offer()).result).toBe("capped");
    expect(t.host.merges).toHaveLength(UNOWNED_MERGE_DAILY_CAP);
    const res = await t.merger.merge({ projectId: "ai", repo: REPO, number: 7 }, "user:andy", {
      ownerApproval: true,
    });
    expect(res).toMatchObject({ merged: true });
  });

  it("GivenTheHostRefusesAnAutomaticUnownedMerge_WhenItIsRetried_ThenTheRefusalSpentNoDailySlot", async () => {
    const t = await setup();
    for (let i = 0; i < UNOWNED_MERGE_DAILY_CAP - 1; i++) {
      expect((await t.offer()).result).toBe("merged");
      t.pr.pullRequest.state = "open";
    }
    t.host.failMerge = new Error("Base branch was modified");
    expect((await t.offer()).result).not.toBe("merged");
    t.host.failMerge = null;
    // Without the release the refusal would have used the last slot.
    expect((await t.offer()).result).toBe("merged");
    expect(t.host.merges).toHaveLength(UNOWNED_MERGE_DAILY_CAP);
  });

  it("GivenACleanUnownedPrOnlyBehindMain_WhenOffered_ThenTheQueueMergesItWithoutUpdatingItsBranch", async () => {
    const t = await setup();
    // Main moved on, with no conflict (AI-607): being behind is not a reason, so it merges as is.
    t.host.behindDefault.add(HEAD);
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toEqual([]);
    expect((await t.offer()).result).toBe("merged");
    expect(t.host.branchUpdates).toEqual([]);
  });

  it("GivenTheDailyCap_WhenItFillsAndADayPasses_ThenAMergeIsRefusedThenAllowedAgain", () => {
    let now = new Date("2026-12-23T00:00:00.000Z");
    const cap = new UnownedMergeCap(() => now, 2);
    cap.claim("ai");
    cap.claim("ai");
    expect(cap.full("ai")).toBe(true);
    expect(() => cap.claim("ai")).toThrow(UNOWNED_MERGE_CAPPED);
    // Another project has its own count.
    expect(cap.full("other")).toBe(false);
    now = new Date("2026-12-24T00:00:00.000Z");
    expect(cap.full("ai")).toBe(false);
    expect(() => cap.claim("ai")).not.toThrow();
  });

  it("GivenAFullCap_WhenAnOwnedPrIsJudgedClean_ThenOfferDecisionSaysCapped", async () => {
    const t = await setup();
    const judged = {
      ticket: t.owner,
      baseline: false,
      owned: true,
      state: "merge",
      result: { mode: "all-clean" as const, gateReasons: [] },
      verdict: { reasons: [], keptFiles: [] },
    };
    expect(offerDecision(judged, false)).toBe("offer");
    expect(offerDecision(judged, true)).toEqual({ result: "capped", ownerMergeFiles: [] });
  });

  it("GivenAnUnownedPrThatConflicts_WhenOffered_ThenTheQueueNeverUpdatesTheBotsBranch", async () => {
    const t = await setup();
    t.host.conflicting.add(7);
    t.host.conflictsWithDefault.add(HEAD);
    expect((await t.offer()).result).toBe("not_clean");
    expect(t.host.branchUpdates).toEqual([]);
    expect(t.host.merges).toEqual([]);
  });
});

describe("PullRequestMerger: a session PR whose ticket is already Done (AI-1266)", () => {
  /** PR 7 as a session's PR on `<KEY>/follow-up`, naming a Done ticket the webhook linked it to. */
  async function followUp(mode: MergeMode = "all-clean", withOwner = true) {
    const t = await setup(mode);
    const done = await t.tracker.createTicket("ai", { title: "shipped" }, "andy");
    await t.tracker.linkPullRequest(
      "ai",
      done.id,
      { number: 7, url: URL, state: "open" },
      "system",
    );
    await t.tracker.updateTicket(
      "ai",
      done.id,
      { stage: { to: "done", forced: true, reason: "earlier PR merged" } },
      "system",
    );
    const headRef = `${done.key}/follow-up`;
    fakeOpenPrs(t.host).set(REPO, {
      items: [
        {
          number: 7,
          url: URL,
          draft: false,
          fromFork: false,
          headRef,
          headSha: HEAD,
          bodyFirstLine: "",
          title: `${done.key}: Follow-up`,
          author: "albernhagen",
          authorKind: "user",
          createdAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      complete: true,
    });
    t.pr.pullRequest = { ...t.pr.pullRequest, headRef, bodyFirstLine: "" };
    t.pr.files = { items: [{ path: "src/a.ts", previousPath: null }], complete: true };
    if (!withOwner) {
      await t.tracker.updateTicket(
        "ai",
        t.owner.id,
        { stage: { to: "cancelled", forced: true, reason: "test" } },
        "system",
      );
    }
    return { ...t, done };
  }

  it("GivenACleanSessionPrNamingADoneTicketWithAFollowUp_WhenOffered_ThenItMergesRecordedOnTheFollowUp", async () => {
    const t = await followUp();
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toEqual([]);
    expect((await t.offer()).result).toBe("merged");
    expect(t.host.merges).toEqual([{ fullName: REPO, number: 7, sha: HEAD }]);
    const events = await t.tracker.listEvents("ai", t.owner.id);
    expect(events.some((e) => e.kind === "comment" && e.body?.includes("merged PR #7"))).toBe(true);
    // The Done ticket is never moved.
    expect((await t.tracker.getTicket("ai", t.done.id))!.stage).toBe("done");
  });

  it("GivenNoFollowUpYet_WhenJudged_ThenItWaitsOnItsTicketsStageAsBefore", async () => {
    const t = await followUp("all-clean", false);
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toContain("not_ready_for_review");
    expect((await t.offer()).result).toBe("not_clean");
  });
});

describe("PullRequestMerger: a packages PR (AI-1435, ADR-0706)", () => {
  const packagesPr = async (mode: MergeMode, checks: string[]) => {
    const t = await setup(mode);
    const app = InMemoryCodeHost.APP_LOGIN;
    const listed = fakeOpenPrs(t.host).get(REPO)!.items[0]!;
    fakeOpenPrs(t.host).set(REPO, {
      items: [{ ...listed, author: app, authorKind: "app", headRef: "packages/run1" }],
      complete: true,
    });
    t.pr.pullRequest.headRef = "packages/run1";
    t.pr.commits.items = [{ sha: HEAD, author: app, verified: true }];
    t.pr.checks.items.push(...checks.map((name) => passed(name)));
    const added = { path: "package.json", previousPath: null, patch: '+    "left-pad": "1.3.0"' };
    fakeSupersession(t.host).patches.set(7, { items: [added], complete: true });
    const body = `<!-- security-review -->\n<!-- reviewed-sha: ${HEAD} -->\n<!-- new-packages: left-pad -->\n### ok`;
    t.host.prComments.set(7, [{ author: REVIEW_BOT_LOGIN, body }]);
    return t;
  };

  it("GivenAReviewCommentTheReviewBotDidntWrite_WhenOffered_ThenItWaitsForAndy", async () => {
    const t = await packagesPr("all-clean", ["scans"]);
    const [comment] = t.host.prComments.get(7)!;
    t.host.prComments.set(7, [{ ...comment!, author: "someone" }]);
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toContain("bot_merge_class");
    await t.offer();
    expect(t.host.merges).toEqual([]);
  });

  it.each([
    ["looked it up", { passed: true, text: "kept" }, true],
    ["failed", { passed: false, text: "kept" }, false],
    ["isn't there yet", { passed: false, text: null }, false],
  ])(
    "GivenAPrReviewedFromMainWhoseReview %s_WhenOffered_ThenItsCommentNeverCounts",
    async (_, kept, ok) => {
      // AI-1518 (ADR-0762): the comment by the review bot is the PR's own workflow's.
      const t = await packagesPr("all-clean", ["scans"]);
      const real = t.host.prComments.get(7)![0]!.body;
      const read = vi.spyOn(t.host, "reviewComment");
      t.merger.workflowChecks = {
        parseYaml: () => null,
        reviewed: async () => false,
        securityReview: async () => ({ ...kept, text: kept.text && real }),
      };
      await t.offer();
      expect(t.host.merges).toHaveLength(ok ? 1 : 0);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it.each(["all-clean", "low-risk"] as const)(
    "GivenDependencyAndSecurityReviewPassed_WhenOfferedUnder %s_ThenItMerges",
    async (mode) => {
      const t = await packagesPr(mode, ["scans"]);
      expect((await t.merger.judge("ai", REPO, 7))?.reasons).toEqual([]);
      expect((await t.offer()).result).toBe("merged");
    },
  );

  it.each(["all-clean", "low-risk"] as const)(
    "GivenAddedGoModulesTheReviewLookedUp_WhenOfferedUnder %s_ThenItMergesAndWithoutThatItWaits",
    async (mode) => {
      const goPr = async (marker: string) => {
        const t = await packagesPr(mode, ["scans"]);
        const patch = "+\ta.com/a v1.0.0";
        fakeSupersession(t.host).patches.set(7, {
          items: [{ path: "go.mod", previousPath: null, patch }],
          complete: true,
        });
        const body = `<!-- security-review -->\n<!-- reviewed-sha: ${HEAD} -->\n${marker}\n### ok`;
        t.host.prComments.set(7, [{ author: REVIEW_BOT_LOGIN, body }]);
        return t;
      };
      const clean = await goPr("<!-- new-go-modules: a.com/a@v1.0.0 -->");
      expect((await clean.offer()).result).toBe("merged");
      const unchecked = await goPr("");
      await unchecked.offer();
      expect(unchecked.host.merges).toEqual([]);
    },
  );

  it("GivenNoDependencyReview_WhenOffered_ThenItWaitsForAndy", async () => {
    const t = await packagesPr("all-clean", []);
    expect((await t.merger.judge("ai", REPO, 7))?.reasons).toContain("bot_merge_class");
    await t.offer();
    expect(t.host.merges).toEqual([]);
  });

  it("GivenManualMerges_WhenOffered_ThenItWaitsForAndy", async () => {
    const t = await packagesPr("manual", ["scans"]);
    await t.offer();
    expect(t.host.merges).toEqual([]);
  });
});
