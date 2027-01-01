import { InMemoryDeploymentStore, type Project, type WorkflowRun } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordOwnWorkflowDeploy } from "./own-workflow-deploys";

/** AI-1515 (ADR-0763): deployments recorded from the runs of a project's own deploy workflow. */

const REPO = "albernhagen/medi";
const SHA = "a".repeat(40);
const RUN_URL = `https://github.com/${REPO}/actions/runs/77`;
/** The default branch's tip, as the code host reports it. */
const TIP = "f".repeat(40);

const medi = {
  id: "medi",
  repos: [REPO, "albernhagen/medi-docs"],
  deployKind: "own-workflow",
  deployWorkflow: "deploy-prod.yml",
  deployUrl: "https://medi.example.com",
} satisfies Partial<Project>;

const deployRun = (over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: "77",
  name: "Deploy prod",
  trigger: "push",
  status: "completed",
  conclusion: "success",
  headBranch: "main",
  headSha: SHA,
  // Never copied: the page is built from the repo and the run id.
  url: "https://elsewhere.example/77",
  path: ".github/workflows/deploy-prod.yml",
  onDefaultBranch: true,
  headRepo: REPO,
  startedAt: "2026-12-31T10:00:00Z",
  finishedAt: "2026-12-31T10:06:00Z",
  ...over,
});

describe("recordOwnWorkflowDeploy", () => {
  let store: InMemoryDeploymentStore;
  let logs: ReturnType<typeof vi.spyOn>;

  /** `main` holds the commits in `merged`; `headContains(repo, head, base)` as the port says. */
  const codeHost = () => {
    const merged = new Set([SHA, "b".repeat(40)]);
    return {
      branchSha: vi.fn(async (_repo: string, branch: string): Promise<string | null> =>
        branch === "main" ? TIP : null,
      ),
      headContains: vi.fn(
        async (_repo: string, head: string, base: string): Promise<boolean | null> =>
          head === TIP && merged.has(base),
      ),
    };
  };
  let host: ReturnType<typeof codeHost>;

  beforeEach(() => {
    host = codeHost();
    store = new InMemoryDeploymentStore();
    logs = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const record = (
    run: Partial<WorkflowRun> = {},
    project: Partial<typeof medi> = {},
    repo = REPO,
  ) => recordOwnWorkflowDeploy(store, host, { ...medi, ...project }, repo, deployRun(run));
  const recorded = () => store.list("medi", "prod");

  it("GivenASucceededRun_WhenItFinishes_ThenOneProdDeploymentHoldsItsCommitPageTimesAndResult", async () => {
    await record();
    expect(await recorded()).toEqual([
      expect.objectContaining({
        environment: "prod",
        kind: "deploy",
        status: "succeeded",
        gitSha: SHA,
        runUrl: RUN_URL,
        startedAt: "2026-12-31T10:00:00.000Z",
        finishedAt: "2026-12-31T10:06:00.000Z",
        url: "https://medi.example.com",
        imageDigest: null,
        revision: null,
        actor: "system",
      }),
    ]);
  });

  it("GivenARun_WhenRecordedTwice_ThenOnlyTheFirstCallReturnsTheDeployment", async () => {
    expect(await record()).toMatchObject({ gitSha: SHA, status: "succeeded" });
    expect(await record()).toBeNull();
  });

  it.each([
    ["push", "failure", "failed"],
    ["push", "timed_out", "failed"],
    ["workflow_dispatch", "success", "succeeded"],
  ] as const)("GivenA%sRun_WhenItEnds%s_ThenItIs%s", async (trigger, conclusion, status) => {
    await record({ trigger, conclusion });
    expect((await recorded()).map((d) => d.status)).toEqual([status]);
  });

  it.each([
    ["a cancelled run", { conclusion: "cancelled" }],
    ["a skipped run", { conclusion: "skipped" }],
    ["another workflow file", { path: ".github/workflows/ci.yml" }],
    ["an unknown workflow file", { path: undefined }],
    ["another branch", { headBranch: "dev", onDefaultBranch: false }],
    ["a pull request run", { trigger: "pull_request" }],
    ["a fork's run", { headRepo: "stranger/medi" }],
    ["a run whose repo isn't named", { headRepo: null }],
    ["a scheduled run", { trigger: "schedule" }],
    ["a run with no start time", { startedAt: null }],
    ["a run with a short commit", { headSha: "abc1234" }],
  ] satisfies [string, Partial<WorkflowRun> | { path: undefined }][])(
    "Given %s, When it finishes, Then nothing is recorded",
    async (_what, over) => {
      await record(over);
      expect(await recorded()).toEqual([]);
    },
  );

  it("GivenAnotherKindNoFileOrASecondRepo_WhenARunFinishes_ThenTheStoreIsNotTouched", async () => {
    const latestGood = vi.spyOn(store, "latestGood");
    const other = (project: object, repo = REPO) =>
      recordOwnWorkflowDeploy(
        store,
        host,
        { ...medi, ...project },
        repo,
        deployRun({ headRepo: repo }),
      );
    await other({ deployKind: "none" });
    await other({ deployKind: "cloud-run" });
    await other({ deployWorkflow: null });
    await other({}, "albernhagen/medi-docs");
    expect(await recorded()).toEqual([]);
    expect(latestGood).not.toHaveBeenCalled();
    expect(host.branchSha).not.toHaveBeenCalled();
  });

  it("GivenATagNamedLikeTheDefaultBranchOnAnUnmergedCommit_WhenItsRunFinishes_ThenNothingIsRecorded", async () => {
    // The event names the tag where it names a branch, so `onDefaultBranch` reads true.
    await record({ headSha: "c".repeat(40) });
    expect(await recorded()).toEqual([]);
    expect(logs.mock.calls.flat().join("\n")).toContain("its commit isn't on the default branch");
  });

  it.each([
    ["the branch's tip is unknown", () => host.branchSha.mockResolvedValueOnce(null)],
    ["the compare is unknown", () => host.headContains.mockResolvedValueOnce(null)],
    ["reading the tip fails", () => host.branchSha.mockRejectedValueOnce(new Error("rate limit"))],
    ["the compare fails", () => host.headContains.mockRejectedValueOnce(new Error("rate limit"))],
  ])(
    "Given %s, When the run is seen again later, Then it is recorded only then",
    async (_what, fail) => {
      fail();
      await expect(record()).resolves.toBeNull();
      expect(await recorded()).toEqual([]);
      expect(logs.mock.calls.flat().join("\n")).toContain("redeliver the event to retry");
      await record();
      expect(await recorded()).toHaveLength(1);
    },
  );

  it("GivenAFailedRun_WhenReRun_ThenEachAttemptIsRecordedOnce", async () => {
    await record({ conclusion: "failure" });
    const second = { startedAt: "2026-12-31T11:00:00Z", finishedAt: "2026-12-31T11:05:00Z" };
    await record({ conclusion: "failure", ...second });
    await record({ conclusion: "failure", ...second });
    const third = { startedAt: "2026-12-31T12:00:00Z", finishedAt: "2026-12-31T12:05:00Z" };
    await record({ conclusion: "success", ...third });
    await record({ conclusion: "success", ...third });
    expect((await recorded()).map((d) => d.status)).toEqual(["succeeded", "failed", "failed"]);
  });

  it("GivenAnOlderGoodRun_WhenReRunAndItSucceeds_ThenItsCommitIsLiveAgain", async () => {
    await record();
    await record({
      id: "78",
      headSha: "b".repeat(40),
      startedAt: "2026-12-31T11:00:00Z",
      finishedAt: "2026-12-31T11:05:00Z",
    });
    expect((await store.latestGood("medi", "prod"))?.gitSha).toBe("b".repeat(40));
    const again = { startedAt: "2026-12-31T12:00:00Z", finishedAt: "2026-12-31T12:05:00Z" };
    await record(again);
    await record(again);
    expect((await recorded()).map((d) => d.gitSha)).toEqual([SHA, "b".repeat(40), SHA]);
    expect((await store.latestGood("medi", "prod"))?.gitSha).toBe(SHA);
  });

  it("GivenAnEarlierGoodDeploy_WhenTheNextIsRecorded_ThenItNamesTheOneItReplaced", async () => {
    await record();
    const [first] = await recorded();
    await record({
      id: "78",
      startedAt: "2026-12-31T12:00:00Z",
      finishedAt: "2026-12-31T12:01:00Z",
    });
    expect((await recorded())[0]).toMatchObject({ previousDeploymentId: first!.id });
  });

  it("GivenTheStoreFails_WhenARunFinishes_ThenItIsLoggedAndNotThrown", async () => {
    vi.spyOn(store, "recordRun").mockRejectedValue(new Error("store down"));
    await expect(record()).resolves.toBeNull();
    expect(logs.mock.calls.flat().join("\n")).toContain("redeliver the event to retry");
  });
});
