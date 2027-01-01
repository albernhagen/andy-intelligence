import { readFileSync } from "node:fs";
import {
  InMemoryAgentTokenSource,
  InMemoryAgentTokenSyncLedger,
  InMemoryDeploymentStore,
  InMemoryOAuthGrantStore,
  InMemoryReviewDispatchLedger,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  TERRAFORM_ENVIRONMENTS,
  type Onboarding,
  type ReviewDispatch,
} from "@andy/contracts";
import { BASELINE_FILES, BASELINE_SOURCE_PATHS, ProjectService } from "@andy/domain";
import { describe, expect, it, vi } from "vitest";
import { createdApp, githubApp, PUBLIC_URL, REPO } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import {
  ONBOARDING_REFRESH_MIN_MS,
  provingRefine,
  readOnboardingRepo,
  REFINE_LOOKBACK_RUNS,
  REFINE_TICKET_PROBES,
} from "./onboarding";

/** AI-381: GET /api/projects/{p}/onboarding and POST …/onboarding/marks over the CodeHost fake. */

const KEY = REPO.toLowerCase();
const SECRET_PATH = "actions/secrets/CLAUDE_CODE_OAUTH_TOKEN";
const ENV_SECRET_PATH = "environments/agent/secrets/CLAUDE_CODE_OAUTH_TOKEN";

async function setup(
  opts: {
    connected?: boolean;
    deployments?: InMemoryDeploymentStore;
    routing?: InMemoryRoutingConfigStore;
    agentTokens?: InMemoryAgentTokenSyncLedger;
    grants?: InMemoryOAuthGrantStore;
    reviewDispatches?: InMemoryReviewDispatchLedger;
  } = {},
) {
  const t = githubApp(
    {},
    {
      ...(opts.deployments ? { deployments: opts.deployments } : {}),
      ...(opts.routing ? { routing: opts.routing } : {}),
      ...(opts.reviewDispatches ? { reviewDispatches: opts.reviewDispatches } : {}),
      ...(opts.grants
        ? {
            mcp: {
              publicUrl: PUBLIC_URL,
              grants: opts.grants,
              clients: new ClientMetadataResolver(),
            },
          }
        : {}),
      ...(opts.agentTokens
        ? {
            agentTokenSync: {
              source: new InMemoryAgentTokenSource(),
              ledger: opts.agentTokens,
              publicUrl: "https://ai.example.com",
              invokerEmail: "sync@example.com",
              verifyInvokerToken: async () => {},
            },
          }
        : {}),
    },
  );
  if (opts.connected !== false) {
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00.000Z" });
  }
  await t.tracker.createProject({ name: "Widgets", key: "WID", repos: [REPO] });
  const read = async (query = "") => {
    const res = await t.call(`/api/projects/wid/onboarding${query}`);
    return { status: res.status, body: (await res.json()) as Onboarding };
  };
  const mark = async (step: string, done = true) => {
    const res = await t.call("/api/projects/wid/onboarding/marks", {
      method: "POST",
      body: JSON.stringify({ step, done }),
    });
    return { status: res.status, body: (await res.json()) as Onboarding };
  };
  const status = (o: Onboarding, key: string) => o.steps.find((s) => s.key === key)?.status;
  /** Every platform file, the limits' files, the ruleset and a main-only environment. */
  const fullyOnboard = () => {
    for (const path of [...BASELINE_FILES, "pnpm-lock.yaml", ".nvmrc"]) t.host.files.set(path, "x");
    t.host.settings.set(`${KEY}#rulesets`, {
      status: 200,
      data: [{ name: "protect-main", enforcement: "active" }],
    });
    t.host.settings.set(`${KEY}#environments/agent`, {
      status: 200,
      data: {
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      },
    });
    t.host.settings.set(`${KEY}#environments/agent/deployment-branch-policies`, {
      status: 200,
      data: { branch_policies: [{ name: "main", type: "branch" }] },
    });
    // AI-565: the App lacks Secrets and Environments until Andy grants them (github-app.md §10).
    for (const path of [SECRET_PATH, ENV_SECRET_PATH]) {
      t.host.settings.set(`${KEY}#${path}`, { status: 403, data: null });
    }
  };
  return { ...t, read, mark, status, fullyOnboard };
}

describe("onboarding API: deploy environments (AI-109: M6.22)", () => {
  it("GivenACloudRunProjectWithASucceededDeployment_WhenRead_ThenTheDeployStepIsDoneWithNothingToRun", async () => {
    const deployments = new InMemoryDeploymentStore();
    const t = await setup({ deployments });
    const project = (await t.tracker.listProjects()).find((p) => p.key === "WID")!;
    await t.tracker.updateProject(project.id, { deployKind: "cloud-run" });
    expect(t.status((await t.read()).body, "deploy_env")).toBe("not_yet");

    await deployments.record({
      projectId: project.id,
      environment: "prod",
      imageDigest: `sha256:${"a".repeat(64)}`,
      gitSha: "b".repeat(40),
      kind: "deploy",
      status: "succeeded",
      startedAt: "2026-11-20T00:00:00.000Z",
      finishedAt: "2026-11-20T00:01:00.000Z",
      actor: "system",
    });
    const step = (await t.read("?refresh=true")).body.steps.find((s) => s.key === "deploy_env")!;
    expect(step.status).toBe("done");
    expect(step.commands).toEqual([]);
  });
});

describe("onboarding API: a project that deploys with deploy kind none (AI-1505)", () => {
  const DEPLOY = ".github/workflows/deploy-prod.yml";
  const SHIPS = `name: Deploy
on:
  push:
    branches: [main]
jobs:
  ship:
    steps:
      - run: gcloud run deploy api --image "$IMAGE" # TEXT-OF-THE-FILE
`;
  const deployStep = (o: Onboarding) => o.steps.find((s) => s.key === "deploy_env")!;

  it("GivenAWorkflowThatDeploysOnPush_WhenRead_ThenTheStepIsAndysAndNamesOnlyTheFile", async () => {
    const t = await setup();
    t.host.files.set(DEPLOY, SHIPS);

    const step = deployStep((await t.read()).body);

    expect(step).toMatchObject({ status: "not_yet", owner: "andy", how: "hand" });
    expect(step.instruction).toContain("deploy-prod.yml");
    expect(step.instruction).toContain("Set the deploy kind to Own workflow");
    expect(step.settings).toBe("defaults");
    expect(JSON.stringify(step)).not.toContain("TEXT-OF-THE-FILE");
  });

  it("GivenTheNotice_WhenAndyMarksItDone_ThenItReadsDoneAndStaysDoneOnTheNextRead", async () => {
    const t = await setup();
    t.host.files.set(DEPLOY, SHIPS);

    expect(t.status((await t.mark("deploy_env")).body, "deploy_env")).toBe("done");
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] });
    const again = await t.read("?refresh=true");
    vi.useRealTimers();
    expect(t.status(again.body, "deploy_env")).toBe("done");
  });

  it("GivenTheNoticeMarkedDone_WhenTheDeployKindBecomesCloudRun_ThenTheGuidedDeployIsNotYetDone", async () => {
    const t = await setup();
    t.host.files.set(DEPLOY, SHIPS);
    await t.mark("deploy_env");
    const project = (await t.tracker.listProjects()).find((p) => p.key === "WID")!;
    const by = { actor: "user:andy", email: "andy@example.com" };

    await new ProjectService(t.tracker, t.host).update(project.id, { deployKind: "cloud-run" }, by);

    const step = deployStep((await t.read()).body);
    expect(step).toMatchObject({ status: "not_yet", marked: null });
    expect(step.commands).toHaveLength(1);
  });

  it("GivenTheNotice_WhenTheFileItFoundIsSavedAsOwnWorkflow_ThenTheStepIsDone", async () => {
    const t = await setup();
    t.host.files.set(DEPLOY, SHIPS);
    const found = (await t.read()).body.deployWorkflowFound;
    const project = (await t.tracker.listProjects()).find((p) => p.key === "WID")!;
    await t.tracker.updateProject(project.id, {
      deployKind: "own-workflow",
      deployWorkflow: found,
    });

    const after = (await t.read()).body;

    expect(found).toBe("deploy-prod.yml");
    expect(deployStep(after)).toMatchObject({ status: "done", owner: "system", marked: null });
    // It gets no Terraform environments of the platform's, as with deploy kind none.
    expect(t.status(after, "terraform_environments")).toBe("done");
  });

  it("GivenADeployStartedByAnotherWorkflow_WhenRead_ThenOwnWorkflowIsNotOffered", async () => {
    const t = await setup();
    t.host.files.set(
      DEPLOY,
      SHIPS.replace(/^on:[\s\S]*?^jobs:/m, "on:\n  workflow_run:\n    workflows: [CI]\njobs:"),
    );

    const read = (await t.read()).body;

    const step = deployStep(read);
    expect(step).toMatchObject({ status: "not_yet", how: "hand" });
    expect(step.instruction).toContain("Own workflow can't follow that yet");
    expect(step.instruction).toContain("Otherwise mark this step done");
    expect(step.settings).toBeUndefined();
    expect(read.deployWorkflowFound).toBeNull();
  });

  it("GivenNoWorkflowThatDeploys_WhenRead_ThenTheStepIsDone", async () => {
    const t = await setup();
    t.host.files.set(".github/workflows/test.yml", "name: Test\non: push\njobs: {}\n");

    const step = deployStep((await t.read()).body);
    expect(step).toMatchObject({ status: "done", owner: "system" });
    // Files under a platform file's name aren't read, so the step doesn't speak for them.
    expect(step.instruction).toContain("such as ci.yml or e2e.yml, isn't read");
  });

  it("GivenAWorkflowThatCantBeRead_WhenRead_ThenTheStepCantTell", async () => {
    const t = await setup();
    t.host.files.set(DEPLOY, SHIPS);
    const read = t.host.readFile.bind(t.host);
    t.host.readFile = (repo: string, path: string, ref?: string) =>
      path === DEPLOY ? Promise.reject(new Error("HTTP 502")) : read(repo, path, ref);

    const step = deployStep((await t.read()).body);

    expect(step).toMatchObject({ status: "unknown", owner: "andy" });
    expect(step.checks[0]?.detail).toContain("HTTP 502");
    expect(JSON.stringify(step)).not.toContain("doesn't deploy");
  });

  it("GivenTerraformsEnvironmentsCantBeRead_WhenTheWorkflowsCan_ThenTheDeployIsStillNoticed", async () => {
    const t = await setup();
    t.host.files.set(DEPLOY, SHIPS);
    t.host.files.set(".github/workflows/plan.yml", "jobs:\n  a:\n    environment: plan\n");
    t.host.settings.set(`${KEY}#`, { status: 403, data: null });

    const { body } = await t.read();

    expect(t.status(body, "terraform_environments")).toBe("unknown");
    expect(deployStep(body)).toMatchObject({ status: "not_yet", owner: "andy" });
  });

  it("GivenTheNotice_WhenReadOnceAndOverMcp_ThenEachFileIsReadOnceAndBothSayTheSame", async () => {
    const grants = new InMemoryOAuthGrantStore();
    const t = await setup({ grants });
    t.host.files.set(DEPLOY, SHIPS);
    const read = vi.spyOn(t.host, "readFile");

    const { body } = await t.read();
    expect(read.mock.calls.filter(([, path]) => path === DEPLOY)).toHaveLength(1);

    const call = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
    const viaMcp = await call("project_setup", { project: "WID" });
    expect(deployStep(viaMcp.data.onboarding as Onboarding)).toEqual(deployStep(body));
  });
});

describe("onboarding API: Terraform approvals (AI-1483)", () => {
  it("GivenACloudRunProject_WhenRead_ThenTheStepShowsGitHubsAnswerLive", async () => {
    const t = await setup();
    const project = (await t.tracker.listProjects()).find((p) => p.key === "WID")!;
    const step = async () =>
      (await t.read()).body.steps.find((s) => s.key === "terraform_environments")!;
    expect(await step()).toMatchObject({ status: "done", owner: "system" });

    await t.tracker.updateProject(project.id, { deployKind: "cloud-run" });
    t.host.settings.set(`${KEY}#`, { status: 200, data: { owner: { id: 7, type: "User" } } });
    t.host.settings.set(`${KEY}#actions/secrets?per_page=100`, { status: 200, data: {} });
    t.host.settings.set(`${KEY}#environments/plan`, { status: 200, data: {} });
    t.host.settings.set(`${KEY}#environments/plan/secrets?per_page=100`, { status: 200, data: {} });
    t.host.settings.set(`${KEY}#environments/plan/deployment_protection_rules`, {
      status: 200,
      data: { custom_deployment_protection_rules: [{ app: { id: Number(createdApp.appId) } }] },
    });
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] });
    const read = await step();
    vi.useRealTimers();

    expect(read.checks.map((c) => c.status)).toEqual(["not_yet", "done", "not_yet", "not_yet"]);
    expect(t.host.settingWrites).toEqual([]);
  });

  it("GivenTheMostARepoCanHold_WhenReadWithAndWithoutTerraform_ThenTheCallsAreTheThreatModelsCaps", async () => {
    const t = await setup();
    // No platform file on main and a first platform files PR open: its reads are made too.
    for (let i = 0; i < 60; i++) t.host.files.set(`.github/workflows/w${i}.yml`, "on: push\n");
    t.host.baselineProposals.push({
      fullName: REPO,
      proposal: {} as never,
      opened: { number: 1, url: `https://github.com/${REPO}/pull/1`, branch: "baseline/abc1234" },
    });
    const answer = (path: string, data: object) =>
      t.host.settings.set(`${KEY}#${path}`, { status: 200, data });
    answer("", { owner: { id: 7, type: "User" } });
    answer("actions/secrets?per_page=100", {});
    for (const env of ["agent", ...TERRAFORM_ENVIRONMENTS]) {
      const path = `environments/${env}`;
      answer(path, { deployment_branch_policy: { custom_branch_policies: true } });
      answer(`${path}/deployment-branch-policies?per_page=100`, {});
      answer(`${path}/secrets?per_page=100`, {});
      answer(`${path}/deployment_protection_rules`, {});
    }
    let calls = 0;
    const counted = new Proxy(t.host, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          // The open PR list is up to five pages, one call each.
          calls += key === "listOpenPullRequests" ? 5 : 1;
          return Reflect.apply(value, target, args);
        };
      },
    });
    const facts = await readOnboardingRepo(counted, REPO, { deployKind: "cloud-run", appId: 1 });
    const withTerraform = calls;
    calls = 0;
    // The workflow files are read here too: only they say that none names an environment.
    const without = await readOnboardingRepo(counted, REPO, { deployKind: "none", appId: 1 });
    expect(without).toMatchObject({ terraform: { kind: "read", value: [] } });
    expect(facts).toMatchObject({ kind: "read", terraform: { kind: "read" } });
    expect(facts).toMatchObject({ baselinePr: { value: { lacksWorkflows: true } } });
    const doc = readFileSync(
      new URL("../../../docs/security/onboarding.md", import.meta.url),
      "utf8",
    );
    expect(doc).toContain(`at most ${withTerraform} calls (${calls} without Terraform)`);
  });
});

describe("onboarding API (AI-381)", () => {
  it("GivenAFullyOnboardedRepo_WhenRead_ThenLiveStepsAreDoneAndHandStepsWaitForAMark", async () => {
    const t = await setup();
    t.fullyOnboard();

    const { status, body } = await t.read();

    expect(status).toBe(200);
    expect(body.limits.every((l) => l.status === "ok")).toBe(true);
    expect(t.status(body, "repo_app")).toBe("done");
    expect(t.status(body, "baseline_pr")).toBe("done");
    expect(t.status(body, "repo_settings")).toBe("done");
    // AI-446: not read here (no answer seeded), so they wait for a read or Andy's mark.
    expect(t.status(body, "reusable_workflows")).toBe("unknown");
    expect(t.status(body, "reviewer_token")).toBe("unknown");
    expect(t.status(body, "agent_environment")).toBe("not_yet");
    // AI-566: the App sees the repo, so the step links nothing to install.
    expect(body.steps.find((s) => s.key === "repo_app")?.link).toBeNull();
  });

  it("GivenTheSourceRepo_WhenPlatformFilesAreAtTheirSourcePaths_ThenThePlatformFilesStepIsDone", async () => {
    // AI-747: the test repo is the platform files' source; it keeps some under template/.
    const t = await setup();
    t.fullyOnboard();
    for (const [path, from] of Object.entries(BASELINE_SOURCE_PATHS)) {
      t.host.files.delete(path);
      t.host.files.set(from, "x");
    }

    expect(t.status((await t.read()).body, "baseline_pr")).toBe("done");
  });

  it("GivenTheSourceRepo_WhenAPlatformFileIsAtNeitherPath_ThenThePlatformFilesStepNamesIt", async () => {
    const t = await setup();
    t.fullyOnboard();
    t.host.files.delete("docs/plain-writing.md");

    const { body } = await t.read();

    expect(t.status(body, "baseline_pr")).toBe("not_yet");
    expect(JSON.stringify(body)).toContain("docs/plain-writing.md");
  });

  it("GivenAProjectWithoutRouting_WhenRead_ThenTheGlobalDefaultsAreSavedOnceAndTheStepIsDone", async () => {
    const routing = new InMemoryRoutingConfigStore();
    const t = await setup({ routing });
    expect(await routing.getProject("wid")).toBeNull();

    expect(t.status((await t.read()).body, "model_routing")).toBe("done");

    const saved = await routing.getProject("wid");
    expect(saved).toMatchObject({ scope: "project", projectId: "wid" });
    // A second read saves nothing new.
    expect(t.status((await t.read()).body, "model_routing")).toBe("done");
    expect(await routing.getProject("wid")).toEqual(saved);
  });

  it("GivenARoutingStoreThatFails_WhenRead_ThenOnlyTheRoutingStepCantTell", async () => {
    const routing = new InMemoryRoutingConfigStore();
    const t = await setup({ routing });
    t.fullyOnboard();
    routing.getProject = () => Promise.reject(new Error("deadline exceeded"));

    const { status, body } = await t.read();

    expect(status).toBe(200);
    const step = body.steps.find((s) => s.key === "model_routing");
    expect(step?.status).toBe("unknown");
    expect(step?.checks[0]?.detail).toBe("couldn't read the routing settings: deadline exceeded");
    expect(t.status(body, "baseline_pr")).toBe("done");
  });

  it("GivenNoRoutingStore_WhenRead_ThenTheRoutingStepIsDoneOnTheBuiltInRouting", async () => {
    const t = await setup();

    expect(t.status((await t.read()).body, "model_routing")).toBe("done");
  });

  it("GivenAnEmptyRepo_WhenRead_ThenEachFailingLimitIsNamed", async () => {
    const t = await setup();

    const { body } = await t.read();

    expect(body.limits.filter((l) => l.status === "fails").map((l) => l.key)).toEqual([
      "pnpm_lock",
      "nvmrc",
    ]);
    expect(t.status(body, "baseline_pr")).toBe("not_yet");
  });

  it("GivenTheAppsBaselinePrIsOpen_WhenRead_ThenTheStepLinksItWithNothingToRun", async () => {
    // AI-563: the registration PR holds workflows too, so there is no finish command.
    const t = await setup();
    await t.host.proposeFiles(REPO, {
      branch: "baseline/1234abc",
      files: [{ path: "README.md", content: "x" }],
      message: "m",
      title: "t",
      body: "b",
    });

    const { body } = await t.read();

    const step = body.steps.find((s) => s.key === "baseline_pr")!;
    expect(step.label).toBe("Merge the platform files PR");
    expect(step.commands).toEqual([]);
    expect(step.link?.label).toMatch(/^Open platform files PR #\d+$/);
  });

  it("GivenARegistrationPrWithoutWorkflowsOnItsBranch_WhenRead_ThenTheStepAddsTheUpdatePr", async () => {
    // A registration PR opened before AI-563: its branch has no agent-run.yml.
    const t = await setup();
    await t.host.proposeFiles(REPO, {
      branch: "baseline/1234abc",
      files: [{ path: "README.md", content: "x" }],
      message: "m",
      title: "t",
      body: "b",
    });
    const reads: string[] = [];
    const read = t.host.readFile.bind(t.host);
    t.host.readFile = async (repo: string, path: string, ref?: string) => {
      reads.push(`${path}@${ref}`);
      return read(repo, path);
    };

    const { body } = await t.read();

    const step = body.steps.find((s) => s.key === "baseline_pr")!;
    expect(reads).toContain(".github/workflows/agent-run.yml@baseline/1234abc");
    expect(step.instruction).toContain("then open the App's update PR");
    expect(step.commands).toEqual([]);
  });

  it("GivenTheInstallationHasNotAcceptedWorkflows_WhenRead_ThenTheStepLinksWhereToAcceptIt", async () => {
    const t = await setup();
    t.host.workflowsRefused.add(KEY);

    const { body } = await t.read();

    const step = body.steps.find((s) => s.key === "baseline_pr")!;
    expect(step.instruction).toContain("hasn't accepted the workflows permission");
    expect(step.link).toEqual({
      label: "Accept the App's permissions",
      url: "https://github.com/settings/installations/1",
    });
    expect(step.commands).toEqual([]);
  });

  it("GivenTheAppsUpdatePrIsOpen_WhenRead_ThenTheStepLinksItWithNothingToRun", async () => {
    const t = await setup();
    await t.host.proposeFiles(REPO, {
      branch: "baseline/update-1a42244",
      files: [{ path: "README.md", content: "x" }],
      message: "m",
      title: "t",
      body: "b",
    });

    const { body } = await t.read();

    const step = body.steps.find((s) => s.key === "baseline_pr")!;
    expect(step.commands).toEqual([]);
    expect(step.link?.label).toMatch(/^Open update PR #\d+$/);
  });

  it("GivenARegistrationAndAnUpdatePrOpen_WhenRead_ThenTheRegistrationPrIsLinked", async () => {
    const t = await setup();
    for (const branch of ["baseline/1234abc", "baseline/update-5678def"]) {
      await t.host.proposeFiles(REPO, {
        branch,
        files: [{ path: "README.md", content: "x" }],
        message: "m",
        title: "t",
        body: "b",
      });
    }

    const { body } = await t.read();

    const step = body.steps.find((s) => s.key === "baseline_pr")!;
    expect(step.link?.label).toMatch(/^Open platform files PR #\d+$/);
  });

  it("GivenEveryBaselineFileOnMain_WhenRead_ThenNoPullRequestIsListed", async () => {
    const t = await setup();
    t.fullyOnboard();
    let listed = 0;
    const list = t.host.listOpenPullRequests.bind(t.host);
    t.host.listOpenPullRequests = (...a) => {
      listed++;
      return list(...a);
    };

    await t.read();

    expect(listed).toBe(0);
  });

  it("GivenARefusedSettingsRead_WhenRead_ThenTheStepIsUnknownNotDone", async () => {
    const t = await setup();
    t.fullyOnboard();
    t.host.settings.set(`${KEY}#rulesets`, { status: 403, data: null });

    const { body } = await t.read();

    expect(t.status(body, "repo_settings")).toBe("unknown");
  });

  it("GivenGitHubIsNotConnected_WhenRead_ThenTheRepoStepIsNotYetAndNothingIsRead", async () => {
    const t = await setup({ connected: false });

    const { body } = await t.read();

    expect(t.status(body, "repo_app")).toBe("not_yet");
    expect(t.status(body, "baseline_pr")).toBe("unknown");
    expect(t.host.settingReads).toEqual([]);
  });

  it("GivenARecentRead_WhenReadAgain_ThenTheCodeHostIsNotAskedTwice", async () => {
    const t = await setup();
    t.fullyOnboard();
    await t.read();
    const reads = t.host.settingReads.length;

    await t.read();
    await t.read("?refresh=true");

    // Within the cache window a refresh younger than its floor reuses the read too.
    expect(t.host.settingReads.length).toBe(reads);
  });

  it("GivenAHandStep_WhenAndyMarksItDone_ThenItIsDoneAndShowsWhoMarkedIt", async () => {
    const t = await setup();
    t.fullyOnboard();

    const { status, body } = await t.mark("reusable_workflows");

    expect(status).toBe(200);
    expect(body.steps.find((s) => s.key === "reusable_workflows")).toMatchObject({
      status: "done",
      marked: { by: "andy@example.com" },
    });
    const cleared = await t.mark("reusable_workflows", false);
    expect(t.status(cleared.body, "reusable_workflows")).toBe("unknown");
  });

  it("GivenAPrReviewedFromMain_WhenRead_ThenOnlyTheKeptReviewShowsTheReviewerWorks", async () => {
    // AI-1518 (ADR-0762): that PR's own workflow can write the review bot's comment.
    const ledger = new InMemoryReviewDispatchLedger();
    const t = await setup({ reviewDispatches: ledger });
    t.fullyOnboard();
    const record = (results: ReviewDispatch["results"]) =>
      ledger.update("wid", () => ({
        state: {
          dispatches: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              repo: REPO,
              pullNumber: 12,
              headSha: "a".repeat(40),
              baseRef: "main",
              attempt: 1,
              runId: "1",
              status: "done",
              results,
              createdAt: "2026-12-31T10:00:00.000Z",
              endedAt: "2026-12-31T10:10:00.000Z",
            },
          ],
        },
        result: null,
      }));
    const comments = (pull: number) =>
      t.host.settings.set(`${KEY}#issues/comments?sort=updated&direction=desc&per_page=30`, {
        status: 200,
        data: [
          {
            user: { login: "github-actions[bot]" },
            body: `<!-- security-review -->\n<!-- reviewed-sha: ${"a".repeat(40)} -->\n### ok`,
            issue_url: `https://api.github.com/repos/${REPO}/issues/${pull}`,
          },
        ],
      });
    let now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    const step = async () => {
      vi.setSystemTime((now += ONBOARDING_REFRESH_MIN_MS));
      return t.status((await t.read("?refresh=true")).body, "reviewer_token");
    };
    try {
      await record([{ role: "security", verdict: "not_reviewed" }]);
      comments(12);
      expect(await step()).toBe("unknown");
      comments(13);
      expect(await step()).toBe("done");
      comments(12);
      await record([{ role: "security", verdict: "failed" }]);
      expect(await step()).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("GivenActionsSettingsAndAFinishedReview_WhenRead_ThenBothStepsAreDoneLive", async () => {
    // AI-446: read through the App; the reviewer token is proven by a review, never read.
    const t = await setup();
    t.fullyOnboard();
    t.host.settings.set(`${KEY}#actions/permissions`, {
      status: 200,
      data: { enabled: true, allowed_actions: "all" },
    });
    t.host.settings.set(`${KEY}#actions/permissions/workflow`, {
      status: 200,
      data: { default_workflow_permissions: "read" },
    });
    const comment = (login: string, body: string) => ({ user: { login }, body });
    const reviewed = `<!-- security-review -->\n<!-- reviewed-sha: ${"a".repeat(40)} -->\n### ok`;
    const comments = `${KEY}#issues/comments?sort=updated&direction=desc&per_page=30`;
    // Someone else's comment with the same text proves nothing; nor does a review that didn't run.
    t.host.settings.set(comments, {
      status: 200,
      data: [
        comment("mallory", reviewed),
        comment("github-actions[bot]", "<!-- security-review -->\n### not run"),
      ],
    });
    let { body } = await t.read();
    expect(t.status(body, "reusable_workflows")).toBe("done");
    expect(t.status(body, "reviewer_token")).toBe("unknown");

    t.host.settings.set(comments, {
      status: 200,
      data: [comment("github-actions[bot]", reviewed)],
    });
    t.host.settings.set(`${KEY}#actions/permissions/workflow`, {
      status: 200,
      data: { default_workflow_permissions: "write" },
    });
    // "Check again" reads afresh once the cached read is 10 s old.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ONBOARDING_REFRESH_MIN_MS });
    try {
      ({ body } = await t.read("?refresh=true"));
    } finally {
      vi.useRealTimers();
    }
    expect(t.status(body, "reviewer_token")).toBe("done");
    expect(t.status(body, "reusable_workflows")).toBe("not_yet");
    expect(JSON.stringify(body)).not.toContain("reviewed-sha");

    // The proof is a recent one: once 30 newer comments push the review out of the read, the
    // step is "Can't tell" again (never "not yet"), and Andy can mark it.
    t.host.settings.set(comments, {
      status: 200,
      data: Array.from({ length: 30 }, (_, i) => comment("someone", `comment ${i}`)),
    });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * ONBOARDING_REFRESH_MIN_MS });
    try {
      ({ body } = await t.read("?refresh=true"));
    } finally {
      vi.useRealTimers();
    }
    expect(t.status(body, "reviewer_token")).toBe("unknown");
  });

  it("GivenTheAppMayNotReadActionsSettings_WhenRead_ThenUnknownAndAMarkCounts", async () => {
    const t = await setup();
    t.fullyOnboard();
    t.host.settings.set(`${KEY}#actions/permissions`, { status: 403, data: null });
    expect(t.status((await t.read()).body, "reusable_workflows")).toBe("unknown");
    expect(t.status((await t.mark("reusable_workflows")).body, "reusable_workflows")).toBe("done");
  });

  it("GivenAStepTheAppReads_WhenMarked_ThenRefusedAsInvalid", async () => {
    const t = await setup();

    expect((await t.mark("builds_on")).status).toBe(400);
  });

  it("GivenARepoSettingRead_WhenOnboarded_ThenNoSecretIsEverRead", async () => {
    const t = await setup();
    t.fullyOnboard();

    await t.read();

    // AI-565: only the two secrets' metadata (names), whose answers never carry a value.
    expect(t.host.settingReads.filter((r) => /secret/i.test(r))).toEqual([`${KEY}#${SECRET_PATH}`]);
  });

  it("GivenTheAppMayReadSecretsAndBothAreSet_WhenRead_ThenBothTokenStepsAreDoneWithoutAMark", async () => {
    const t = await setup();
    t.fullyOnboard();
    for (const path of [SECRET_PATH, ENV_SECRET_PATH]) {
      t.host.settings.set(`${KEY}#${path}`, {
        status: 200,
        data: { name: "CLAUDE_CODE_OAUTH_TOKEN" },
      });
    }
    const { body } = await t.read();
    expect(t.status(body, "reviewer_token")).toBe("done");
    expect(t.status(body, "agent_environment")).toBe("done");
  });

  it("GivenTheControlPlaneHoldsTheToken_WhenRead_ThenAManagedRepoShowsNoTokenCommandButTheSourceDoes", async () => {
    const agentTokens = new InMemoryAgentTokenSyncLedger();
    await agentTokens.put({
      token: "stored",
      version: "1",
      checkedAt: "2026-12-05T12:00:00.000Z",
      repos: [],
    });
    const t = await setup({ agentTokens });
    await t.tracker.createProject({ name: "Gadgets", key: "GAD", repos: ["albernhagen/gadgets"] });
    const commands = async (project: string) => {
      const body = (await (
        await t.call(`/api/projects/${project}/onboarding`)
      ).json()) as Onboarding;
      return ["reviewer_token", "agent_environment"].map(
        (key) => body.steps.find((s) => s.key === key)?.commands.length,
      );
    };
    expect(await commands("gad")).toEqual([0, 0]);
    // The platform source repo keeps its own secrets: the sync never writes there.
    expect(await commands("wid")).toEqual([1, 1]);
  });

  it("GivenTheRefusedSecretsRead_WhenRead_ThenTheCheckNamesTheGrantAndItsRunbookStep", async () => {
    const t = await setup();
    t.fullyOnboard();
    const { body } = await t.read();
    const step = body.steps.find((s) => s.key === "reviewer_token");
    expect(step?.checks[0]?.detail).toMatch(/Secrets \(runbook github-app.md §10\)/);
  });

  it("GivenAnUnknownProject_WhenRead_ThenNotFound", async () => {
    const t = await setup();

    expect((await t.call("/api/projects/nope/onboarding")).status).toBe(404);
  });
});

describe("provingRefine (AI-381)", () => {
  const NOW = new Date("2026-11-25T12:00:00.000Z");

  it("GivenAnUpNextTicketAndASucceededRefine_WhenRead_ThenItIsSucceededWithTheCandidate", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "First story" }, "system");
    await tracker.updateTicket("wid", ticket.id, { fields: { upNextRank: "0001" } }, "system");
    const run = await runs.create({
      projectId: "wid",
      ticketId: ticket.id,
      step: "refine",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
      prompt: "x",
      maxTurns: 1,
    });
    await runs.update(run.id, { status: "running" }, ["queued"]);
    await runs.update(run.id, { status: "succeeded", endedAt: NOW.toISOString() }, ["running"]);

    const refine = await provingRefine(tracker, runs, "wid", NOW);

    expect(refine).toMatchObject({
      runId: run.id,
      ticketKey: "WID-1",
      status: "succeeded",
      candidate: { key: "WID-1" },
    });
  });

  const ROUTE = { harness: "claude-code", provider: "claude-sub", model: "sonnet" } as const;
  async function endedRun(
    runs: InMemoryRunStore,
    ticketId: string,
    step: "refine" | "build",
    status: "succeeded" | "failed",
    endedAt: string,
  ) {
    const run = await runs.create({
      projectId: "wid",
      ticketId,
      step,
      route: ROUTE,
      tier: "fast",
      deadline: null,
      prompt: "x",
      maxTurns: 1,
    });
    await runs.update(run.id, { status: "running" }, ["queued"]);
    await runs.update(run.id, { status, endedAt }, ["running"]);
    return run;
  }

  async function fillWindow(runs: InMemoryRunStore, ticketId: string) {
    for (let i = 0; i <= REFINE_LOOKBACK_RUNS; i++) {
      const ms = String(i).padStart(3, "0");
      await endedRun(runs, ticketId, "build", "failed", `2026-11-21T00:00:00.${ms}Z`);
    }
  }

  it("GivenASucceededRefineThenMoreOtherRunsThanTheCap_WhenRead_ThenStillSucceeded", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "First story" }, "system");
    await tracker.updateTicket(
      "wid",
      ticket.id,
      { stage: { to: "ready", reason: null } },
      "system",
    );
    const proving = await endedRun(
      runs,
      ticket.id,
      "refine",
      "succeeded",
      "2026-11-20T00:00:00.000Z",
    );
    for (let i = 0; i <= REFINE_LOOKBACK_RUNS; i++) {
      await endedRun(
        runs,
        ticket.id,
        "build",
        "failed",
        `2026-11-21T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`,
      );
    }

    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({
      runId: proving.id,
      status: "succeeded",
    });
  });

  it("GivenACappedWindowWithAFailedRefineAndAnOlderSuccess_WhenRead_ThenTheProbeFindsTheSuccess", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "First story" }, "system");
    await tracker.updateTicket(
      "wid",
      ticket.id,
      { stage: { to: "ready", reason: null } },
      "system",
    );
    const ok = await endedRun(runs, ticket.id, "refine", "succeeded", "2026-11-01T00:00:00.000Z");
    await fillWindow(runs, ticket.id);
    await endedRun(runs, ticket.id, "refine", "failed", "2026-11-24T00:00:00.000Z");

    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({
      runId: ok.id,
      status: "succeeded",
    });
  });

  it("GivenACappedWindowAndASuccessOnABacklogTicket_WhenRead_ThenTheProbeFindsIt", async () => {
    // AI-430: Backlog tickets are probed too, so a refine there isn't out of sight.
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "First story" }, "system");
    const ok = await endedRun(runs, ticket.id, "refine", "succeeded", "2026-11-01T00:00:00.000Z");
    await fillWindow(runs, ticket.id);

    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({
      runId: ok.id,
      status: "succeeded",
    });
  });

  it("GivenACappedWindowAndEveryTicketRead_WhenNoRefineRan_ThenNoneNotUnknown", async () => {
    // AI-430: a new project (few tickets, or none) is certain: a refine always runs on a ticket.
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "First story" }, "system");
    await fillWindow(runs, ticket.id);
    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({ status: "none" });

    await endedRun(runs, ticket.id, "refine", "failed", "2026-10-01T00:00:00.000Z");
    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({ status: "failed" });
  });

  it("GivenACappedWindowAndARefinedTicketRetypedToAnEpic_WhenRead_ThenItsRefineCounts", async () => {
    // Adversarial review (PR #505): refine can make its ticket an epic; the probe reads epics too.
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "Big idea" }, "system");
    const ok = await endedRun(runs, ticket.id, "refine", "succeeded", "2026-11-01T00:00:00.000Z");
    await tracker.updateTicket("wid", ticket.id, { fields: { type: "epic" } }, "system");
    await fillWindow(runs, ticket.id);
    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({
      status: "succeeded",
      runId: ok.id,
    });
  });

  it("GivenACappedWindowAndExactlyAsManyTicketsAsTheProbe_WhenNoRefineRan_ThenNone", async () => {
    // The boundary: every one of the 20 is read, so the answer is still certain.
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    let last = "";
    for (let i = 0; i < REFINE_TICKET_PROBES; i++) {
      last = (await tracker.createTicket("wid", { title: `Story ${i}` }, "system")).id;
    }
    await fillWindow(runs, last);
    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({ status: "none" });
  });

  it("GivenACappedWindowAndMoreTicketsThanTheProbe_WhenNoneSeen_ThenUnknownNotNone", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    let last = "";
    for (let i = 0; i <= REFINE_TICKET_PROBES; i++) {
      last = (await tracker.createTicket("wid", { title: `Story ${i}` }, "system")).id;
    }
    await fillWindow(runs, last);

    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({ status: "unknown" });
  });

  it("GivenASucceededRefineThenAFailedOne_WhenRead_ThenTheSucceededOneCounts", async () => {
    const tracker = new InMemoryWorkTracker();
    const runs = new InMemoryRunStore();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    const ticket = await tracker.createTicket("wid", { title: "First story" }, "system");
    const ok = await endedRun(runs, ticket.id, "refine", "succeeded", "2026-11-20T00:00:00.000Z");
    await endedRun(runs, ticket.id, "refine", "failed", "2026-11-22T00:00:00.000Z");

    expect(await provingRefine(tracker, runs, "wid", NOW)).toMatchObject({
      runId: ok.id,
      status: "succeeded",
    });
  });

  it("GivenNoRefine_WhenRead_ThenNoneAndNoCandidateWithoutUpNext", async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "Widgets", key: "WID" });
    await tracker.createTicket("wid", { title: "Idea" }, "system");

    expect(await provingRefine(tracker, new InMemoryRunStore(), "wid", NOW)).toMatchObject({
      status: "none",
      candidate: null,
    });
  });
});
