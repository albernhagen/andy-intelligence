import { describe, expect, it } from "vitest";
import {
  InMemoryCodeHost,
  type HeadCheck,
  type PullRequest,
  type RunApproval,
  type WorkflowRun,
} from "@andy/contracts";
import { failedRequiredChecks } from "./failed-required-checks";
import { decideRunGate, judgeRunGate, runGateProtected, type RunGateFacts } from "./run-gate";
import { checksState } from "./unowned-pr-checks";

const REPO = "acme/app";
const HEAD = "a".repeat(40);

const run = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: "77",
  name: "security-review",
  trigger: "pull_request",
  status: "queued",
  conclusion: null,
  headBranch: "agent/AI-1",
  headSha: HEAD,
  url: "https://github.com/acme/app/actions/runs/77",
  headRepo: REPO,
  ...over,
});

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 12,
  state: "open",
  draft: false,
  title: "AI-1: thing",
  bodyFirstLine: "",
  fromFork: false,
  intoDefaultBranch: true,
  headRef: "agent/AI-1",
  headSha: HEAD,
  baseRef: "main",
  url: "https://github.com/acme/app/pull/12",
  ...over,
});

const facts = (over: Partial<RunGateFacts> = {}): RunGateFacts => ({
  repo: REPO,
  environment: "review",
  defaultBranch: "main",
  run: run(),
  prs: [pr()],
  range: {
    status: "diverged",
    commits: { items: [], complete: true },
    files: { items: ["apps/web/src/a.ts"], complete: true },
  },
  ...over,
});

const range = (paths: string[], complete = true) => ({
  status: "diverged" as const,
  commits: { items: [], complete: true },
  files: { items: paths, complete },
});

describe("decideRunGate", () => {
  it("GivenASameRepoPrChangingNoProtectedPath_WhenDecided_ThenApproved", () => {
    expect(decideRunGate(facts())).toEqual({
      approved: true,
      reason: "PR #12 changes no file a job with secrets runs.",
    });
  });

  it("GivenAPrChangingAWorkflow_WhenDecided_ThenRefusedNamingThePath", () => {
    const d = decideRunGate(facts({ range: range([".github/workflows/ci.yml"]) }));
    expect(d.approved).toBe(false);
    expect(d.reason).toContain(".github/workflows/ci.yml");
  });

  it("GivenAPrChangingAReviewScriptOrLocalAction_WhenDecided_ThenRefused", () => {
    for (const path of [
      "scripts/review-gate.mjs",
      "platform/actions/agent-review-prepare/action.yml",
      ".claude/settings.json",
      ".mcp.json",
    ]) {
      expect(decideRunGate(facts({ range: range([path]) })).approved).toBe(false);
    }
  });

  it("GivenAPrChangingOnlyOwnerMergeFilesNoJobRuns_WhenDecided_ThenApproved", () => {
    // Andy's pick (Dec 26): only workflow and review-script PRs lose the agent review.
    const paths = ["AGENTS.md", "packages/domain/src/gate.ts", "infra/main.tf"];
    expect(decideRunGate(facts({ range: range(paths) })).approved).toBe(true);
  });

  it("GivenAFileRenamedOutOfAProtectedPath_WhenDecided_ThenTheOldNameRefusesIt", () => {
    // The host lists a rename under both names (CommitRange.files).
    const d = decideRunGate(facts({ range: range(["tmp/x.yml", ".github/workflows/x.yml"]) }));
    expect(d.approved).toBe(false);
  });

  it("GivenATruncatedFileList_WhenDecided_ThenRefused", () => {
    const d = decideRunGate(facts({ range: range(["apps/a.ts"], false) }));
    expect(d).toMatchObject({ approved: false });
    expect(d.reason).toContain("more files than can be listed");
  });

  it("GivenNoFileList_WhenDecided_ThenRefused", () => {
    expect(decideRunGate(facts({ range: null })).approved).toBe(false);
    const noFiles = { status: "diverged" as const, commits: { items: [], complete: true } };
    expect(decideRunGate(facts({ range: noFiles })).approved).toBe(false);
  });

  it("GivenAnEnvironmentOutsideTheGatedList_WhenDecided_ThenRefused", () => {
    const d = decideRunGate(facts({ environment: "deploy" }));
    expect(d.reason).toContain("Environment deploy");
    expect(decideRunGate(facts({ environment: "agent" })).approved).toBe(true);
    expect(decideRunGate(facts({ environment: "plan" })).approved).toBe(true); // AI-1280
  });

  it("GivenThePreviewCheckEnvironment_WhenDecided_ThenTheSameRuleAsAgentDecides", () => {
    // AI-1311: preview-check holds the model credential, so it gets agent's rule, not a looser one.
    const mainDispatch = run({ headBranch: "main", trigger: "workflow_dispatch" });
    const identical = { status: "identical" as const, commits: { items: [], complete: true } };
    const cases: Partial<RunGateFacts>[] = [
      {},
      { range: null },
      { range: range([".github/workflows/x.yml"]) },
      { prs: [], run: mainDispatch, range: null },
      { prs: [], run: mainDispatch, range: identical },
    ];
    for (const c of cases) {
      expect(decideRunGate(facts({ ...c, environment: "preview-check" }))).toEqual(
        decideRunGate(facts({ ...c, environment: "agent" })),
      );
    }
    // The preview job's own run: agent-run.yml dispatched on main.
    const preview = { prs: [], run: mainDispatch, range: identical, environment: "preview-check" };
    expect(decideRunGate(facts(preview)).approved).toBe(true);
  });

  it("GivenAForkOrClosedOrOffDefaultPr_WhenDecided_ThenRefused", () => {
    for (const p of [
      pr({ fromFork: true }),
      pr({ state: "closed" }),
      pr({ intoDefaultBranch: false, baseRef: "feature" }),
    ]) {
      expect(decideRunGate(facts({ prs: [p] })).approved).toBe(false);
    }
  });

  it("GivenThePrHeadMovedPastTheRun_WhenDecided_ThenRefused", () => {
    const d = decideRunGate(facts({ prs: [pr({ headSha: "b".repeat(40) })] }));
    expect(d.reason).toContain("isn't the run's commit");
  });

  it("GivenARunFromAnotherRepo_WhenDecided_ThenRefused", () => {
    expect(decideRunGate(facts({ run: run({ headRepo: "fork/app" }) })).approved).toBe(false);
    expect(decideRunGate(facts({ run: run({ headRepo: null }) })).approved).toBe(false);
  });

  it("GivenNoPrOnAnotherBranch_WhenDecided_ThenRefused", () => {
    expect(decideRunGate(facts({ prs: [] })).approved).toBe(false);
  });

  it("GivenADispatchOnTheDefaultBranchTip_WhenDecided_ThenApproved", () => {
    const d = decideRunGate(
      facts({
        prs: [],
        run: run({
          trigger: "workflow_dispatch",
          headBranch: "main",
          path: ".github/workflows/system-security-review.yml",
        }),
        range: { status: "identical", commits: { items: [], complete: true } },
      }),
    );
    expect(d.approved).toBe(true);
  });

  describe("a review run started from the default branch (AI-1433)", () => {
    const onMain = (over: Partial<WorkflowRun> = {}, rest: Partial<RunGateFacts> = {}) =>
      facts({
        prs: [],
        run: run({
          trigger: "workflow_dispatch",
          headBranch: "main",
          path: ".github/workflows/review-dispatch.yml",
          startedByControlPlane: true,
          ...over,
        }),
        range: { status: "identical", commits: { items: [], complete: true } },
        openReview: true,
        ...rest,
      });

    it("GivenTheControlPlanesRunOfAnOpenReview_WhenDecided_ThenApproved", () => {
      expect(decideRunGate(onMain()).approved).toBe(true);
    });

    it("GivenAnotherStarter_WhenDecided_ThenRefused", () => {
      for (const startedByControlPlane of [false, undefined]) {
        const d = decideRunGate(onMain({ startedByControlPlane }));
        expect(d).toEqual({
          approved: false,
          reason: "The control plane didn't start this review run.",
        });
      }
    });

    it("GivenNoOpenReview_WhenDecided_ThenRefused", () => {
      const d = decideRunGate(onMain({}, { openReview: false }));
      expect(d).toEqual({ approved: false, reason: "The review run matches no open review." });
    });

    it("GivenAnUnknownWorkflow_WhenDecided_ThenRefusedInReviewOnly", () => {
      expect(decideRunGate(onMain({ path: undefined })).approved).toBe(false);
      const agent = onMain({ path: undefined }, { environment: "agent" });
      expect(decideRunGate(agent).approved).toBe(true);
    });

    it("GivenTheWorkflowOnAnotherBranch_WhenDecided_ThenRefused", () => {
      expect(decideRunGate(onMain({ headBranch: "claude/x" })).approved).toBe(false);
    });

    it("GivenTheHost_WhenJudged_ThenOnlyTheRecordsAnswerOpensIt", async () => {
      const host = new InMemoryCodeHost([
        { fullName: REPO, defaultBranch: "main", private: false, url: "https://x.test" },
      ]);
      const { id } = (await host.dispatchWorkflow(REPO, "review-dispatch.yml", {}))!;
      host.workflowRuns.get(id)!.run.headRepo = REPO;
      host.listCommitsBetween = async () => ({
        status: "identical",
        commits: { items: [], complete: true },
      });
      const request = { repo: REPO, runId: id, environment: "review", prNumbers: [] };
      expect((await judgeRunGate(host, request, async (_r, run) => run === id)).approved).toBe(
        true,
      );
      expect((await judgeRunGate(host, request, async () => false)).approved).toBe(false);
      expect((await judgeRunGate(host, request)).approved).toBe(false);
      const unreadable = () => Promise.reject(new Error("store down"));
      expect((await judgeRunGate(host, request, unreadable)).approved).toBe(false);
    });
  });

  it("GivenADefaultBranchRunOffItsCommits_WhenDecided_ThenRefused", () => {
    const base = { prs: [], run: run({ trigger: "workflow_dispatch", headBranch: "main" }) };
    expect(decideRunGate(facts({ ...base, range: range([]) })).approved).toBe(false);
    expect(decideRunGate(facts({ ...base, range: null })).approved).toBe(false);
    const pull = run({ trigger: "pull_request", headBranch: "main" });
    const identical = { status: "identical" as const, commits: { items: [], complete: true } };
    expect(decideRunGate(facts({ prs: [], run: pull, range: identical })).approved).toBe(false);
  });

  describe("preview (AI-1299)", () => {
    const CLOSED = "2026-12-28T10:00:00Z";
    const AFTER = "2026-12-28T10:00:05Z";
    const closedPr = (over: Partial<PullRequest> = {}) =>
      pr({ state: "merged", closedAt: CLOSED, ...over });
    const closeRun = (over: Partial<WorkflowRun> = {}) =>
      run({ name: "preview", createdAt: AFTER, ...over });
    const preview = (over: Partial<RunGateFacts> = {}) =>
      facts({ environment: "preview", run: closeRun(), prs: [closedPr()], ...over });

    it("GivenAnOpenSameRepoPrChangingNoProtectedPath_WhenDecided_ThenApproved", () => {
      const d = decideRunGate(facts({ environment: "preview" }));
      expect(d.approved).toBe(true);
    });

    it("GivenAnOpenPrChangingAProtectedPath_WhenDecided_ThenRefused", () => {
      const d = decideRunGate(
        facts({ environment: "preview", range: range([".github/workflows/preview.yml"]) }),
      );
      expect(d.approved).toBe(false);
      expect(d.reason).toContain(".github/workflows/preview.yml");
    });

    it("GivenAClosedOrMergedPrsCloseRun_WhenDecided_ThenApproved", () => {
      expect(decideRunGate(preview()).approved).toBe(true);
      expect(decideRunGate(preview({ prs: [closedPr({ state: "closed" })] })).approved).toBe(true);
    });

    it("GivenAClosedPrsRunCreatedBeforeItClosed_WhenDecided_ThenRefused", () => {
      const early = closeRun({ createdAt: "2026-12-28T09:59:59Z" });
      const d = decideRunGate(preview({ run: early }));
      expect(d.approved).toBe(false);
      expect(d.reason).toContain("didn't start after it closed");
    });

    it("GivenAClosedPrsRunWithNoTimes_WhenDecided_ThenRefused", () => {
      expect(decideRunGate(preview({ run: closeRun({ createdAt: null }) })).approved).toBe(false);
      expect(decideRunGate(preview({ run: closeRun({ createdAt: undefined }) })).approved).toBe(
        false,
      );
      expect(decideRunGate(preview({ prs: [closedPr({ closedAt: null })] })).approved).toBe(false);
    });

    it("GivenAClosedPrsRunFromAnotherTrigger_WhenDecided_ThenRefused", () => {
      for (const trigger of ["pull_request_target", "workflow_dispatch", "push"]) {
        expect(decideRunGate(preview({ run: closeRun({ trigger }) })).approved).toBe(false);
      }
    });

    it("GivenAClosedPrsRunInAnotherGatedEnvironment_WhenDecided_ThenRefused", () => {
      for (const environment of ["agent", "review", "plan"]) {
        const d = decideRunGate(preview({ environment }));
        expect(d).toEqual({ approved: false, reason: "PR #12 isn't open." });
      }
    });

    it("GivenAClosedPrFromAForkMovedOrChangingAProtectedPath_WhenDecided_ThenRefused", () => {
      expect(decideRunGate(preview({ prs: [closedPr({ fromFork: true })] })).approved).toBe(false);
      expect(decideRunGate(preview({ run: closeRun({ headRepo: "fork/app" }) })).approved).toBe(
        false,
      );
      const moved = decideRunGate(preview({ prs: [closedPr({ headSha: "b".repeat(40) })] }));
      expect(moved.reason).toContain("isn't the run's commit");
      const guarded = decideRunGate(preview({ range: range([".github/workflows/preview.yml"]) }));
      expect(guarded.approved).toBe(false);
      const offDefault = closedPr({ intoDefaultBranch: false, baseRef: "feature" });
      expect(decideRunGate(preview({ prs: [offDefault] })).approved).toBe(false);
    });
  });

  it("GivenTooManyPrs_WhenDecided_ThenRefused", () => {
    const prs = Array.from({ length: 6 }, (_, i) => pr({ number: i + 1 }));
    expect(decideRunGate(facts({ prs })).approved).toBe(false);
  });
});

/** AI-1451 (ADR-0720): a PR that changes infra/ gets `plan` only once Andy approved that run. */
describe("the plan environment on an infra/ PR", () => {
  const andys = (over: Partial<RunApproval> = {}): RunApproval => ({
    state: "approved",
    environments: ["plan-approval"],
    by: "Acme",
    byPerson: true,
    ...over,
  });
  const plan = (over: Partial<RunGateFacts> = {}) =>
    decideRunGate(
      facts({ environment: "plan", range: range(["infra/control-plane/main.tf"]), ...over }),
    );

  it("GivenNoApproval_WhenDecided_ThenRefusedNamingWhereToApprove", () => {
    const d = plan({ approvals: [] });
    expect(d.approved).toBe(false);
    expect(d.reason).toContain("plan-approval");
  });

  it("GivenAndysApprovalOfTheRun_WhenDecided_ThenApproved", () => {
    expect(plan({ approvals: [andys()] }).approved).toBe(true);
    // One approval can cover several environments, and an earlier rejection of a re-run is past.
    const both = andys({ environments: ["other", "plan-approval"] });
    expect(plan({ approvals: [andys({ state: "rejected" }), both] }).approved).toBe(true);
  });

  it("GivenAnApprovalThatIsntAndysForThisEnvironment_WhenDecided_ThenRefused", () => {
    const wrong: Partial<RunApproval>[] = [
      { state: "rejected" },
      { state: "pending" },
      { environments: ["plan"] },
      { environments: [] },
      { by: "acme[bot]", byPerson: false },
      { byPerson: false },
      { by: "someone" },
      { by: null },
    ];
    for (const over of wrong) {
      expect(plan({ approvals: [andys(over)] }).approved, JSON.stringify(over)).toBe(false);
    }
  });

  it("GivenApprovalsThatWerentRead_WhenDecided_ThenRefused", () => {
    expect(plan({ approvals: null }).reason).toContain("couldn't be read");
    expect(plan().approved).toBe(false);
  });

  it("GivenAFileMovedOutOfInfra_WhenDecided_ThenItsOldNameNeedsTheApproval", () => {
    const moved = range(["docs/main.tf", "infra/control-plane/main.tf"]);
    expect(plan({ range: moved, approvals: [] }).approved).toBe(false);
  });

  it("GivenAnInfraFolderDeeperInTheRepo_WhenDecided_ThenItNeedsTheApproval", () => {
    for (const path of ["apps/x/infra/main.tf", "apps/infra/a.ts", "template/infra/x/main.tf"]) {
      expect(plan({ range: range([path]), approvals: [] }).approved, path).toBe(false);
      expect(plan({ range: range([path]), approvals: [andys()] }).approved, path).toBe(true);
    }
    const moved = range(["docs/main.tf", "apps/x/infra/main.tf"]);
    expect(plan({ range: moved, approvals: [] }).approved).toBe(false);
  });

  it("GivenAProtectedPathToo_WhenDecided_ThenAnApprovalDoesNotHelp", () => {
    const paths = range(["infra/x.tf", ".github/workflows/terraform-plan.yml"]);
    expect(plan({ range: paths, approvals: [andys()] }).approved).toBe(false);
  });

  it("GivenANewerHead_WhenTheApprovedRunAsks_ThenRefused", () => {
    const d = plan({ prs: [pr({ headSha: "b".repeat(40) })], approvals: [andys()] });
    expect(d.approved).toBe(false);
  });

  it("GivenAnotherEnvironmentOrNoInfraChange_WhenDecided_ThenNoApprovalIsNeeded", () => {
    for (const environment of ["agent", "review", "preview-check", "preview"]) {
      expect(plan({ environment }).approved).toBe(true);
    }
    expect(plan({ range: range(["apps/infrared/a.ts", "infra.md", "docs/infra"]) }).approved).toBe(
      true,
    );
  });

  it("GivenARunFromMain_WhenDecided_ThenApprovedAsBefore", () => {
    const identical = { status: "identical" as const, commits: { items: [], complete: true } };
    for (const trigger of ["workflow_dispatch", "schedule"]) {
      const onMain = run({ headBranch: "main", trigger });
      expect(plan({ prs: [], run: onMain, range: identical }).approved).toBe(true);
    }
  });

  it("GivenAnInfraPrsPlanWaitingOrRefused_WhenFixesAreConsidered_ThenThereIsNothingToFix", () => {
    const required = [{ name: "check", sourceId: "1" }];
    const check = (name: string, conclusion: HeadCheck["conclusion"]): HeadCheck => ({
      name,
      status: conclusion ? "completed" : "queued",
      conclusion,
      sourceId: "1",
    });
    for (const plans of [
      [check("plan-approval", null)],
      [check("plan-approval", "failure"), check("plan", "skipped")],
      [check("plan-approval", "success"), check("plan", "failure")],
    ]) {
      const items = [check("check", "success"), ...plans];
      // A ticket's PR, then one no ticket names.
      const looked = failedRequiredChecks(required, { items, complete: true });
      expect(looked).toMatchObject({ settled: true, failed: [], reviewFailed: [] });
      expect(checksState(required, items)).toMatchObject({ failed: [], waiting: [] });
    }
  });
});

describe("runGateProtected", () => {
  it.each([
    ".github/dependabot.yml",
    "template/.github/pull_request_template.md",
    "platform/actions/e2e/action.yml",
    "tools/platform/actions/x/action.yml",
  ])("GivenAPrThatChanges %s_WhenItsRunAsksForSecrets_ThenEveryEnvironmentIsRefused", (path) => {
    // AI-1471 (ADR-0731): builds may edit these, at any depth.
    for (const environment of ["agent", "review", "preview-check", "plan", "preview"]) {
      const d = decideRunGate(facts({ environment, range: range([path]) }));
      expect(d.approved, environment).toBe(false);
      expect(d.reason, environment).toContain(path);
    }
  });

  it("GivenPaths_WhenMatched_ThenOnlyProtectedOnesOnceEach", () => {
    expect(runGateProtected(["a.ts", ".github/ci.yml", ".github/ci.yml", "x/CODEOWNERS"])).toEqual([
      ".github/ci.yml",
      "x/CODEOWNERS",
    ]);
  });
});

describe("judgeRunGate", () => {
  function host() {
    const h = new InMemoryCodeHost();
    h.install({ fullName: REPO, defaultBranch: "main", private: false, url: "https://x.test" });
    h.workflowRuns.set("77", {
      repo: REPO,
      workflow: "security-review.yml",
      inputs: {},
      run: run(),
    });
    h.pullRequests.set(12, {
      pullRequest: pr(),
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return h;
  }
  const request = { repo: REPO, runId: "77", environment: "review", prNumbers: [12] };

  it("GivenAPrWithSafeChanges_WhenJudged_ThenApproved", async () => {
    const h = host();
    h.commitRanges.set(`main...${HEAD}`, range(["apps/web/a.ts"]));
    expect((await judgeRunGate(h, request)).approved).toBe(true);
  });

  it("GivenThePrChangesAWorkflow_WhenJudged_ThenRefusedNamingIt", async () => {
    const h = host();
    h.commitRanges.set(`main...${HEAD}`, range([".github/workflows/ci.yml"]));
    const d = await judgeRunGate(h, request);
    expect(d).toMatchObject({ approved: false });
    expect(d.reason).toContain(".github/workflows/ci.yml");
  });

  it("GivenAnInfraPr_WhenJudgedForPlan_ThenItsOwnRunsApprovalDecides", async () => {
    const h = host();
    h.commitRanges.set(`main...${HEAD}`, range(["infra/main.tf"]));
    const plan = { ...request, environment: "plan" };
    expect((await judgeRunGate(h, plan)).approved).toBe(false);
    const approval: RunApproval = {
      state: "approved",
      environments: ["plan-approval"],
      by: "acme",
      byPerson: true,
    };
    h.runGate.approvals.set("76", [approval]); // an older commit's run
    expect((await judgeRunGate(h, plan)).approved).toBe(false);
    h.runGate.approvals.set("77", [approval]);
    expect((await judgeRunGate(h, plan)).approved).toBe(true);
    for (const read of [() => Promise.reject(new Error("502")), () => Promise.resolve(null)]) {
      h.listRunApprovals = read;
      expect((await judgeRunGate(h, plan)).approved).toBe(false);
      // Nothing else reads the approvals.
      expect((await judgeRunGate(h, request)).approved).toBe(true);
    }
  });

  it("GivenAFailedRead_WhenJudged_ThenRefusedWithoutThrowing", async () => {
    const h = host();
    h.listCommitsBetween = () => Promise.reject(new Error("boom"));
    const d = await judgeRunGate(h, request);
    expect(d).toEqual({
      approved: false,
      reason: "A read from the code host failed, so the run gets no secrets.",
    });
  });

  it("GivenAnUnknownRunOrPr_WhenJudged_ThenRefused", async () => {
    const h = host();
    expect((await judgeRunGate(h, { ...request, runId: "78" })).approved).toBe(false);
    expect((await judgeRunGate(h, { ...request, prNumbers: [13] })).approved).toBe(false);
  });

  it("GivenNoCompareAnswer_WhenJudged_ThenRefused", async () => {
    expect((await judgeRunGate(host(), request)).approved).toBe(false);
  });
});
