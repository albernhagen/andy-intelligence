import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  MergeModeChoice,
  fakeOpenPrs,
  type ChangedPatch,
  type HeadCheck,
  type Listing,
  type OpenPullRequest,
  type Project,
  type PullRequestCommit,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeVerdict } from "./merge-verdict";
import { TicketService } from "./tickets";
import {
  DEPENDABOT_LOGIN,
  headChecksState,
  npmClassMiss,
  ownerTicketOf,
  unownedMergeMiss,
} from "./unowned-merge";
import { ownerMergeNote, type UnownedOffer } from "./unowned-offer";
import { UnownedPullRequests } from "./unowned-prs";

const REPO = "albernhagen/andy-intelligence";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const H = 60 * 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");
const url = (n: number) => `https://github.com/${REPO}/pull/${n}`;

const open = (n: number, over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  number: n,
  url: url(n),
  draft: false,
  fromFork: false,
  headRef: `dependabot/npm_and_yarn/zod-${n}`,
  headSha: sha(n),
  bodyFirstLine: "Bumps zod.",
  title: `AI-${n}: Bump zod`,
  author: DEPENDABOT_LOGIN,
  authorKind: "bot",
  createdAt: ago(30 * H),
  ...over,
});

const bump = (from: string, to: string, path = "package.json"): ChangedPatch => ({
  path,
  previousPath: null,
  patch: `@@ -1,3 +1,3 @@\n-    "zod": "${from}",\n+    "zod": "${to}",`,
});
const lockfile: ChangedPatch = { path: "pnpm-lock.yaml", previousPath: null, patch: null };
const patches = (...items: ChangedPatch[]) => ({ items, complete: true });
const commits = (...items: PullRequestCommit[]) => ({ items, complete: true });
const byBot: PullRequestCommit = { sha: sha(1), author: DEPENDABOT_LOGIN, verified: true };

const check = (conclusion: HeadCheck["conclusion"], name = "ci"): HeadCheck => ({
  name,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  sourceId: null,
});

describe("npmClassMiss (ADR-0116's npm class)", () => {
  it("GivenPatchAndMinorUpdatesOfA1xPackage_WhenClassed_ThenItIsInTheClass", () => {
    expect(npmClassMiss(patches(bump("^3.22.0", "^3.22.4"), lockfile))).toBeNull();
    expect(npmClassMiss(patches(bump("3.22.0", "3.24.0", "apps/web/package.json")))).toBeNull();
  });

  it.each([
    [[bump("^3.22.0", "^4.0.0")], "it is a major update"],
    [[bump("^0.4.0", "^0.5.0")], "it updates a 0.x package"],
    [[bump("^3.22.0", "^3.21.0")], "a version doesn't go up"],
    [[bump("latest", "next")], "a version isn't plain numbers"],
    [[lockfile], "its package.json changes aren't plain version updates"],
    [[bump("1.0.0", "1.0.1", "go.mod")], "it changes files other than npm manifests and lockfiles"],
    [
      [{ path: "package.json", previousPath: null, patch: '+  "onlyBuiltDependencies": [' }],
      "its package.json changes aren't plain version updates",
    ],
  ])("GivenAnyOtherChange_WhenClassed_ThenItMisses %#", (items, why) => {
    expect(npmClassMiss(patches(...items))).toBe(why);
  });

  it("GivenAFileListTheHostCut_WhenClassed_ThenItMisses", () => {
    expect(npmClassMiss({ items: [bump("1.0.0", "1.0.1")], complete: false })).toMatch(/read/);
  });
});

const changed = (path: string) => ({ items: [{ path, previousPath: null }], complete: true });

describe("headChecksState (every check on the head, ADR-0116)", () => {
  it("GivenEachMix_WhenJudged_ThenOnlyAllFinishedAndPassedCounts", () => {
    const of = (...items: HeadCheck[]) =>
      headChecksState({ items, complete: true }, changed("a.ts"));
    expect(of(check("success"), check("skipped", "evals"), check("neutral", "x"))).toBe("passed");
    expect(of(check("success"), check("failure", "ui-screenshots"))).toBe("failed");
    expect(of(check("success"), check("cancelled", "review"))).toBe("failed");
    expect(of(check("success"), check(null, "review"))).toBe("pending");
    expect(of()).toBe("pending");
    expect(headChecksState({ items: [check("success")], complete: false }, changed("a.ts"))).toBe(
      "pending",
    );
  });

  it("GivenAnInfraPrsPlanWaitingOrRefused_WhenJudged_ThenThePlanDoesNotHoldIt", () => {
    // AI-1451: waiting for Andy, rejected by him, or refused by the secrets check.
    const plans = [
      [check(null, "plan-approval")],
      [check("failure", "plan-approval"), check("skipped", "plan")],
      [check("success", "plan-approval"), check("failure", "plan")],
    ];
    const renamed = { items: [{ path: "x.tf", previousPath: "infra/x.tf" }], complete: true };
    for (const plan of plans) {
      const checks = { items: [check("success"), ...plan], complete: true };
      expect(headChecksState(checks, changed("infra/control-plane/main.tf"))).toBe("passed");
      expect(headChecksState(checks, renamed)).toBe("passed");
      expect(headChecksState(checks, changed("a.ts"))).not.toBe("passed");
      // AI-1485: a deeper infra/ folder may not be a kept path, so its plan still counts.
      expect(headChecksState(checks, changed("apps/x/infra/main.tf"))).not.toBe("passed");
      const red = { ...checks, items: [...checks.items, check("failure", "ui-screenshots")] };
      expect(headChecksState(red, changed("infra/x.tf"))).toBe("failed");
    }
    // The plan's checks alone never count as passed.
    const only = { items: [check("success", "plan")], complete: true };
    expect(headChecksState(only, changed("infra/x.tf"))).toBe("pending");
  });
});

describe("unownedMergeMiss", () => {
  const miss = (
    listed: OpenPullRequest | undefined,
    c = commits(byBot),
    p: Listing<ChangedPatch> | null = patches(bump("1.2.0", "1.3.0")),
  ) => unownedMergeMiss("AI", { listed, commits: c, patches: p });

  it("GivenADependabotNpmMinorWithOnlyItsOwnCommits_WhenJudged_ThenItMayMergeOnItsOwn", () => {
    expect(miss(open(5))).toBeNull();
  });

  it("GivenADependabotMajor_WhenJudged_ThenAndyMergesIt", () => {
    expect(miss(open(5), commits(byBot), patches(bump("1.2.0", "2.0.0")))).toMatch(
      /outside Dependabot's npm patch and minor class: it is a major update/,
    );
  });

  it("GivenACommitPushedOnTheBotsBranch_WhenJudged_ThenAndyMergesIt", () => {
    const pushed = { sha: sha(2), author: "someone", verified: true };
    expect(miss(open(5), commits(byBot, pushed))).toMatch(/isn't its author's own/);
    expect(miss(open(5), commits({ ...byBot, verified: false }))).toMatch(/isn't its author's own/);
  });

  it("GivenAnotherBotOrAnUnlistedPr_WhenJudged_ThenAndyMergesIt", () => {
    expect(miss(open(5, { author: "renovate[bot]" }))).toMatch(/only Dependabot's/);
    expect(miss(undefined)).toMatch(/couldn't be read/);
    // A PR naming a ticket isn't an unowned PR at all.
    expect(miss(open(5, { headRef: "AI-5/x" }))).toMatch(/couldn't be read/);
  });

  it("GivenTheAppsOwnPrOrATicketlessSessionPr_WhenJudged_ThenNoClassApplies", () => {
    const app = "andy-intelligence[bot]";
    const appPr = open(6, { author: app, authorKind: "app", headRef: "review/weekly" });
    expect(miss(appPr, commits({ sha: sha(3), author: app, verified: true }), null)).toBeNull();
    const session = open(7, { author: "albernhagen", authorKind: "user", headRef: "claude/x" });
    expect(miss(session, commits(), null)).toBeNull();
  });

  describe("a packages PR (AI-1435)", () => {
    const app = "andy-intelligence[bot]";
    const own = { sha: sha(3), author: app, verified: true };
    const patch = '@@ @@\n-    "a": "1.0.0"\n+    "a": "1.0.0",\n+    "@pw/test": "1.2.3"';
    const files = (...paths: string[]) => ({
      items: paths.map((path) => ({ path, previousPath: null, patch })),
      complete: true,
    });
    const head = sha(3);
    const reviewed = (packages: string, at = head) =>
      `<!-- security-review -->\n<!-- reviewed-sha: ${at} -->\n${packages}\n### ✅ Security review`;
    const green = [check("success", "scans"), check("success", "security-review")];
    const judge = (over: {
      commits?: Listing<PullRequestCommit>;
      files?: Listing<ChangedPatch> | null;
      checks?: HeadCheck[];
      review?: { headSha: string; comment: string | null };
      headRef?: string;
    }) =>
      unownedMergeMiss("AI", {
        listed: open(9, {
          author: app,
          authorKind: "app",
          headRef: over.headRef ?? "packages/run1",
        }),
        commits: commits(own),
        patches: null,
        files: files("apps/web/package.json", "pnpm-lock.yaml"),
        review: { headSha: head, comment: reviewed("<!-- new-packages: left-pad @pw/test -->") },
        ...over,
        checks: { items: over.checks ?? green, complete: true },
      });

    it("GivenBothSecurityChecksPassed_WhenJudged_ThenItMayMergeOnItsOwn", () => {
      expect(judge({})).toBeNull();
    });

    it("GivenItAlsoAddsAScript_WhenJudged_ThenOnlyAndyMergesIt", () => {
      // AI-1455 (ADR-0732): every check green, and still his.
      expect(judge({ headRef: "packages/scripts/run1" })).toMatch(
        /adds a package.json script is always Andy's merge/,
      );
    });

    it.each([
      ["dependency review skipped", [check("skipped", "scans"), green[1]!], /dependency review/],
      ["no dependency review", [green[1]!], /dependency review/],
      ["the security review missing", [green[0]!], /the security review/],
      ["the security review running", [green[0]!, check(null, "security-review")], /security/],
      ["one of two runs red", [...green, check("failure", "security-review")], /security review/],
    ])("GivenA packages PR with %s_WhenJudged_ThenAndyMergesIt", (_what, checks, why) => {
      expect(judge({ checks })).toMatch(why);
    });

    it.each([
      ["was skipped by design", "<!-- security-review -->\n### ⏭️ Security review: skipped"],
      ["has no comment", null],
      ["names no package", reviewed("")],
      ["names another package", reviewed("<!-- new-packages: @pw/tes -->")],
      ["read an older head", reviewed("<!-- new-packages: @pw/test -->", sha(4))],
      ["only quotes the marker lower down", reviewed("text\n<!-- new-packages: @pw/test -->")],
    ])("GivenAGreenSecurityReviewThat %s_WhenJudged_ThenAndyMergesIt", (_what, comment) => {
      expect(judge({ review: { headSha: head, comment } })).toMatch(/didn't look up every package/);
    });

    it("GivenAPackageJsonPatchThatCantBeRead_WhenJudged_ThenAndyMergesIt", () => {
      const unread = { path: "package.json", previousPath: null, patch: null };
      expect(judge({ files: { items: [unread], complete: true } })).toMatch(/didn't look up/);
      expect(judge({ files: files("pnpm-lock.yaml") })).toMatch(/didn't look up/);
    });

    it("GivenAnythingButItsOneCommitOnPackageFiles_WhenJudged_ThenAndyMergesIt", () => {
      expect(judge({ commits: commits(own, own) })).toMatch(/more than its one commit/);
      expect(judge({ commits: commits({ ...own, author: "x" }) })).toMatch(/isn't its author's/);
      expect(judge({ files: null })).toMatch(/couldn't all be read/);
      expect(judge({ files: { ...files("package.json"), complete: false } })).toMatch(/couldn't/);
      for (const path of [
        ".npmrc",
        "pnpm-workspace.yaml",
        "src/package.json.ts",
        "x/pnpm-lock.yaml",
      ]) {
        expect(judge({ files: files("package.json", path) })).toMatch(/files other than/);
      }
    });

    describe("that adds Go modules (AI-1475, ADR-0739)", () => {
      const goMod = (...lines: string[]): ChangedPatch => ({
        path: "svc/go.mod",
        previousPath: null,
        patch: ["@@ -1,3 +1,4 @@", " module x", ...lines].join("\n"),
      });
      const goSum: ChangedPatch = { path: "svc/go.sum", previousPath: null, patch: null };
      const add = goMod("+require (", "+\ta.com/a v1.0.0", "+\tb.com/b v0.2.0 // indirect", "+)");
      const go = (patch: ChangedPatch, over: Parameters<typeof judge>[0] = {}) =>
        judge({
          files: { items: [patch, goSum], complete: true },
          review: {
            headSha: head,
            comment: reviewed("<!-- new-go-modules: a.com/a@v1.0.0 b.com/b@v0.2.0 -->"),
          },
          ...over,
        });

      it("GivenEveryModuleWasLookedUp_WhenJudged_ThenItMergesUnderEveryModeButManual", () => {
        expect(go(add)).toBeNull();
        for (const mode of MergeModeChoice.options) {
          const { verdict } = mergeVerdict(
            {
              gateClean: true,
              files: { items: [{ path: "svc/go.mod", previousPath: null }], complete: true },
              labels: [],
              acceptedHead: false,
              upToDate: true,
              conflicts: false,
              openFindings: 0,
              readyForReview: true,
              mainChecks: { state: "passed", failing: [] },
              headPassesMainRed: false,
              outsideBotClass: go(add) !== null,
              npmClass: true,
            },
            mode,
          );
          expect(verdict, mode).toBe(mode === "manual" ? "wait" : "merge");
        }
      });

      it("GivenALineOnlyMovedOrRemarked_WhenJudged_ThenItAddsNothing", () => {
        const moved = goMod(
          "-require a.com/c v1.0.0",
          "+\ta.com/c v1.0.0 // indirect",
          "+\ta.com/a v1.0.0",
        );
        expect(go(moved)).toBeNull();
      });

      it.each([
        ["names only one", "<!-- new-go-modules: a.com/a@v1.0.0 -->"],
        ["names another version", "<!-- new-go-modules: a.com/a@v1.0.1 b.com/b@v0.2.0 -->"],
        ["names npm packages", "<!-- new-packages: a.com/a@v1.0.0 b.com/b@v0.2.0 -->"],
        ["is from older platform files", "### ok"],
        [
          "quotes the marker lower down",
          "### ok\n<!-- new-go-modules: a.com/a@v1.0.0 b.com/b@v0.2.0 -->",
        ],
      ])("GivenAReviewThat %s_WhenJudged_ThenAndyMergesIt", (_what, marker) => {
        const review = { headSha: head, comment: reviewed(marker) };
        expect(go(add, { review })).toMatch(/didn't look up every Go module/);
      });

      it("GivenAReviewOfAnotherHeadOrNone_WhenJudged_ThenAndyMergesIt", () => {
        const { comment } = {
          comment: reviewed("<!-- new-go-modules: a.com/a@v1.0.0 b.com/b@v0.2.0 -->", sha(4)),
        };
        expect(go(add, { review: { headSha: head, comment } })).toMatch(/didn't look up/);
        expect(go(add, { review: { headSha: head, comment: null } })).toMatch(/didn't look up/);
        expect(go(add, { checks: [green[1]!] })).toMatch(/dependency review/);
      });

      it.each([
        [["-\ta.com/a v0.9.0", "+\ta.com/a v1.0.0"], /changes the version of a module/],
        [["-\ta.com/c v0.9.0", "+\ta.com/a v1.0.0"], /changes the version of a module/],
        [["+\ta.com/a v1.0.0", "+replace a.com/a => b.com/b v0.2.0"], /changes more in go.mod/],
        [["+\ta.com/a v1.0.0", "-go 1.24", "+go 1.25"], /changes more in go.mod/],
        [["+toolchain go1.25.0"], /changes more in go.mod/],
        [["+\ta.com/a v0.0.0-20230101000000-abcdefabcdef"], /changes more in go.mod/],
        [[], /adds no Go module/],
      ])("GivenAnyOtherGoModChange_WhenJudged_ThenAndyMergesIt %#", (lines, why) => {
        expect(go(goMod(...lines))).toMatch(why);
      });

      it("GivenOtherFilesOrAnUnreadPatch_WhenJudged_ThenAndyMergesIt", () => {
        expect(go({ ...add, patch: null })).toMatch(/couldn't be read/);
        expect(go({ ...add, previousPath: "go.mod" })).toMatch(/files other than go.mod/);
        for (const path of ["go.work", "package.json", "main.go"]) {
          const items = [add, { path, previousPath: null, patch: "" }];
          expect(go(add, { files: { items, complete: true } })).toMatch(/files other than go.mod/);
        }
      });
    });
  });

  it("GivenAnImprovePrWithSignedAppCommits_WhenJudged_ThenAndyMergesIt", () => {
    // ADR-0535: pinned by its branch, not by its commits staying unsigned.
    const app = "andy-intelligence[bot]";
    const improve = open(8, { author: app, authorKind: "app", headRef: "improve/run1/1" });
    const signed = commits({ sha: sha(5), author: app, verified: true });
    expect(miss(improve, signed, null)).toMatch(/Improve PR is always Andy's merge/);
  });

  it("GivenADocsPrAutopilotSent_WhenJudged_ThenAndyMergesIt_AndOneHeSentFollowsTheMode", () => {
    const app = "andy-intelligence[bot]";
    const signed = commits({ sha: sha(5), author: app, verified: true });
    const docs = (headRef: string) => open(8, { author: app, authorKind: "app", headRef });
    expect(miss(docs("docs/ai-autopilot-20261230120000-abc123"), signed, null)).toMatch(
      /docs PR Autopilot sent is always Andy's merge/,
    );
    expect(miss(docs("docs/ai-20261230120000-abc123"), signed, null)).toBeNull();
  });

  it("GivenASessionPrWithAnotherAuthorsOrUnsignedCommit_WhenJudged_ThenTheCommitRuleDoesNotApply", () => {
    // ADR-0485: like a ticket's session PR (ADR-0223), its update-from-main commits (ADR-0246)
    // aren't the author's own; the gate's checks and both reviews judge its code instead.
    const session = open(7, { author: "albernhagen", authorKind: "user", headRef: "claude/x" });
    const foreign = { sha: sha(4), author: "someone", verified: false };
    expect(miss(session, commits(foreign), null)).toBeNull();
  });
});

describe("UnownedPullRequests: clean PRs go to the merge queue (AI-992)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let sweeper: UnownedPullRequests;
  let offer: ReturnType<typeof vi.fn<(...a: unknown[]) => Promise<UnownedOffer>>>;

  const list = (pr: OpenPullRequest, checks: HeadCheck[]) => {
    fakeOpenPrs(host).set(REPO, { items: [pr], complete: true });
    host.pullRequests.set(pr.number, {
      pullRequest: {
        number: pr.number,
        state: "open",
        draft: false,
        title: "ignored",
        bodyFirstLine: pr.bodyFirstLine,
        fromFork: false,
        intoDefaultBranch: true,
        headRef: pr.headRef,
        headSha: pr.headSha,
        baseRef: "main",
        url: pr.url,
      },
      files: { items: [], complete: true },
      checks: { items: checks, complete: true },
      commits: { items: [], complete: true },
    });
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    tracker = new InMemoryWorkTracker(() => NOW);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    const service = new TicketService(
      tracker,
      null,
      async () => {},
      () => NOW,
    );
    offer = vi.fn(async () => ({ result: "queued", ownerMergeFiles: [] }));
    sweeper = new UnownedPullRequests(
      host,
      tracker,
      () => service,
      { start: vi.fn(), activeForTicket: async () => [] },
      null,
      () => NOW,
    ).offerWith(offer);
  });

  it("GivenACleanUnownedPr_WhenSwept_ThenItsOwnerIsFiledAndThePrIsOfferedNotFlagged", async () => {
    list(open(40), [check("success")]);
    const result = await sweeper.sweep(project);
    expect(result.owned).toEqual([40]);
    expect(result.offered).toEqual([40]);
    expect(result.flagged).toEqual([]);
    expect(offer).toHaveBeenCalledWith(project, REPO, 40);
    const [owner] = await tracker.listTickets(project.id);
    expect(owner).toMatchObject({ stage: "ready_for_review", needsAttention: false });
    // The owner ticket is what the merger judges the PR through.
    const pr = (await host.getPullRequest(REPO, 40))!;
    expect((await ownerTicketOf(tracker, project, REPO, pr))?.id).toBe(owner!.id);
  });

  it("GivenARedOrRunningUnownedPr_WhenSwept_ThenItIsNotOffered", async () => {
    list(open(41), [check(null)]);
    await sweeper.sweep(project);
    expect(offer).not.toHaveBeenCalled();
  });

  it("GivenACleanPrOnOwnerMergeFiles_WhenSwept_ThenItsOwnerIsFlaggedOnceWithTheFiles", async () => {
    offer.mockResolvedValue({
      result: "andys_merge",
      ownerMergeFiles: [".github/workflows/ci.yml", "AGENTS.md"],
    });
    list(open(42, { createdAt: ago(3 * H) }), [check("success")]);
    expect((await sweeper.sweep(project)).flagged).toEqual([42]);
    const [owner] = await tracker.listTickets(project.id);
    expect(owner!.needsAttention).toBe(true);
    expect(owner!.needsYouReason).toMatchObject({ cause: "pr_unowned" });
    const note = owner!.needsYouReason?.kind === "system" ? owner!.needsYouReason.note : "";
    expect(ownerMergeNote(REPO, 42, [".github/workflows/ci.yml", "AGENTS.md"])).toContain(note);
    expect(note).toContain("waits only for your merge");
    expect(note).toContain("`.github/workflows/ci.yml`, `AGENTS.md`");
    // The next sweep writes nothing new for the same files.
    expect((await sweeper.sweep(project)).flagged).toEqual([]);
  });

  describe("a session PR whose ticket is already Done or Cancelled (AI-1266)", () => {
    const closedTicket = async (to: "done" | "cancelled") => {
      const t = await tracker.createTicket(project.id, { title: "shipped" }, "andy");
      return tracker.updateTicket(
        project.id,
        t.id,
        { stage: { to, forced: true, reason: "test" } },
        "system",
      );
    };
    const session = (n: number, key: string, over: Partial<OpenPullRequest> = {}) =>
      open(n, {
        author: "albernhagen",
        authorKind: "user",
        headRef: `${key}/follow-up`,
        bodyFirstLine: "",
        createdAt: ago(3 * H),
        ...over,
      });

    it.each(["done", "cancelled"] as const)(
      "GivenACleanSessionPrNamingA%sTicket_WhenSwept_ThenItGetsAFollowUpInReviewThatIsOffered",
      async (stage) => {
        const named = await closedTicket(stage);
        list(session(50, named.key), [check("success")]);
        const result = await sweeper.sweep(project);
        expect(result.owned).toEqual([50]);
        expect(result.offered).toEqual([50]);
        const followUp = (await tracker.listTickets(project.id)).find((t) => t.id !== named.id)!;
        expect(followUp).toMatchObject({ stage: "ready_for_review", needsAttention: false });
        // It links the PR and names the closed ticket.
        expect(await tracker.getLatestPullRequest(project.id, followUp.id)).toMatchObject({
          number: 50,
          url: url(50),
        });
        expect(followUp.body).toContain(named.key);
        expect(followUp.body).toContain(url(50));
        // The closed ticket is never reopened or moved.
        expect((await tracker.getTicket(project.id, named.id))!.stage).toBe(stage);
        // The merger judges the PR through the follow-up.
        const pr = (await host.getPullRequest(REPO, 50))!;
        expect((await ownerTicketOf(tracker, project, REPO, pr))?.id).toBe(followUp.id);
      },
    );

    it("GivenAPrNamingAnOpenTicketOrABotOrDraftPrNamingADoneOne_WhenSwept_ThenNoFollowUpIsFiled", async () => {
      const openTicket = await tracker.createTicket(project.id, { title: "open" }, "andy");
      list(session(51, openTicket.key), [check("success")]);
      expect((await sweeper.sweep(project)).owned).toEqual([]);
      const done = await closedTicket("done");
      for (const pr of [
        session(52, done.key, { authorKind: "bot", author: "renovate[bot]" }),
        session(53, done.key, { draft: true }),
        session(54, done.key, { headRef: `agent/${done.key}/run1` }),
      ]) {
        list(pr, [check("success")]);
        expect((await sweeper.sweep(project)).owned).toEqual([]);
      }
      expect(offer).not.toHaveBeenCalled();
    });

    it("GivenTheNamedTicketIsKnownClosed_WhenItsMergeIsJudged_ThenItIsASessionPr", () => {
      const pr = session(55, "AI-7");
      const facts = { listed: pr, commits: commits(), patches: null };
      expect(unownedMergeMiss("AI", facts)).toMatch(/couldn't be read/);
      expect(unownedMergeMiss("AI", { ...facts, closedKey: "AI-7" })).toBeNull();
      expect(unownedMergeMiss("AI", { ...facts, closedKey: "AI-8" })).toMatch(/couldn't be read/);
    });
  });

  it("GivenAnOwnerTicketMovedOutOfReview_WhenLookedUp_ThenThePrHasNoOwnerToJudgeThrough", async () => {
    list(open(43), [check("success")]);
    await sweeper.sweep(project);
    const [owner] = await tracker.listTickets(project.id);
    await tracker.updateTicket(
      project.id,
      owner!.id,
      { stage: { to: "backlog", forced: true, reason: "test" } },
      "system",
    );
    const pr = (await host.getPullRequest(REPO, 43))!;
    expect(await ownerTicketOf(tracker, project, REPO, pr)).toBeNull();
  });
});
