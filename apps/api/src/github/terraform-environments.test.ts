import {
  InMemoryCodeHost,
  InMemoryWorkTracker,
  type DeployKind,
  type RepoSettingRead,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { NewProjectSetup, setupNeedsYouTitle } from "./new-project-setup";
import { BASELINE_SOURCE } from "./registration";
import { readTerraformFacts } from "./terraform-environments";

/** AI-1483: the Terraform environments, created at a platform files PR's merge and read live. */

const REPO = "albernhagen/web";
const OWNER = { id: 7, login: "albernhagen", type: "User" };
const APP = 42;
const MAIN_ONLY = { protected_branches: false, custom_branch_policies: true };
const ALL = ["plan-approval", "plan", "apply-approval", "apply"];
const PLAN_WORKFLOW = `on: pull_request
jobs:
  plan:
    environment: plan
    env:
      TF_VAR_x: \${{ secrets.TF_VAR_X }}
`;

interface PutBody {
  reviewers?: { type: string; id: number }[];
  prevent_self_review?: boolean;
  deployment_branch_policy?: object | null;
}

/** An environment as GitHub answers it after a PUT. */
const stored = (body: PutBody) => ({
  deployment_branch_policy: body.deployment_branch_policy ?? null,
  protection_rules: body.reviewers?.length
    ? [
        {
          type: "required_reviewers",
          prevent_self_review: body.prevent_self_review,
          reviewers: body.reviewers.map((r) => ({ type: r.type, reviewer: { id: r.id } })),
        },
      ]
    : [],
});

/** A GitHub that keeps environments between calls. */
class StatefulHost extends InMemoryCodeHost {
  /** The next writes to a subpath that answer 502; `stored`: GitHub kept them all the same. */
  readonly failing = new Map<string, { times: number; stored?: boolean }>();

  put(subpath: string, data: unknown, status = 200) {
    this.settings.set(`${REPO}#${subpath}`, { status, data });
  }

  environment(env: string, body: PutBody = {}, branches: string[] = [], secrets: string[] = []) {
    const path = `environments/${env}`;
    this.put(path, stored(body));
    this.put(`${path}/deployment-branch-policies?per_page=100`, {
      branch_policies: branches.map((name) => ({ name, type: "branch" })),
    });
    this.put(`${path}/secrets?per_page=100`, { secrets: secrets.map((name) => ({ name })) });
    this.put(`${path}/deployment_protection_rules`, { custom_deployment_protection_rules: [] });
  }

  override async writeRepoSetting(
    ...args: Parameters<InMemoryCodeHost["writeRepoSetting"]>
  ): Promise<RepoSettingRead | null> {
    const res = await super.writeRepoSetting(...args);
    const [, , subpath, body] = args;
    const fail = this.failing.get(subpath);
    if (fail && fail.times-- > 0) {
      if (fail.stored) this.keep(subpath, body);
      return { status: 502, data: null };
    }
    if (res?.status === 200) this.keep(subpath, body);
    return res;
  }

  private keep(subpath: string, body: unknown) {
    const m = /^environments\/([\w-]+)(?:\/([\w-]+))?$/.exec(subpath);
    if (!m) return;
    if (!m[2]) this.environment(m[1]!, body as PutBody);
    else if (m[2] === "deployment-branch-policies")
      this.put(`${subpath}?per_page=100`, { branch_policies: [body] });
    else
      this.put(subpath, {
        custom_deployment_protection_rules: [
          { enabled: true, app: { id: (body as { integration_id: number }).integration_id } },
        ],
      });
  }
}

async function setup(opts: { deployKind?: DeployKind; workflow?: string; owner?: object } = {}) {
  const repo = (fullName: string) => ({
    fullName,
    defaultBranch: "main",
    private: false,
    url: `https://github.com/${fullName}`,
  });
  const host = new StatefulHost([repo(BASELINE_SOURCE), repo(REPO)]);
  if (opts.workflow) host.files.set(".github/workflows/plan.yml", opts.workflow);
  host.put("", { owner: opts.owner ?? OWNER });
  host.put("actions/secrets?per_page=100", { secrets: [] });
  // The other environments are set up already: these tests are about Terraform's.
  host.environment("agent", { deployment_branch_policy: MAIN_ONLY });
  host.put("environments/agent/deployment-branch-policies", {
    branch_policies: [{ name: "main" }],
  });
  for (const env of ["agent", "review", "preview"]) {
    if (env !== "agent") host.environment(env);
    host.put(`environments/${env}/deployment_protection_rules`, {
      custom_deployment_protection_rules: [{ app: { id: APP } }],
    });
  }
  const tracker = new InMemoryWorkTracker();
  const created = await tracker.createProject({ name: "Web", key: "WEB", repos: [REPO] });
  const project = { ...created, deployKind: opts.deployKind ?? "none" };
  const merge = (branch = "baseline/update-def5678", appId: string | null = String(APP)) =>
    new NewProjectSetup(host, tracker, {
      appId: async () => appId,
      settings: { configAt: async () => ({}) as never, applyTo: async () => [] },
    }).baselineMerged(project, REPO, branch);
  const ticket = async () =>
    (await tracker.listTickets(project.id, { needsAttention: true })).find(
      (t) => t.title === setupNeedsYouTitle(REPO),
    );
  const facts = (deployKind: DeployKind = project.deployKind, name = REPO) =>
    readTerraformFacts(
      host,
      { name, workflows: opts.workflow ? [{ name: "plan.yml", text: opts.workflow }] : [] },
      deployKind,
      APP,
    );
  const writes = () => host.settingWrites.map((w) => w.key.replace(`${REPO}#environments/`, ""));
  return { host, merge, ticket, facts, writes };
}

describe("Terraform environments at a platform files merge (AI-1483)", () => {
  it.each(["baseline/abc1234", "baseline/update-def5678"])(
    "GivenACloudRunProject_When%sMerges_ThenEachMissingEnvironmentIsCreatedWithItsRules",
    async (branch) => {
      const t = await setup({ deployKind: "cloud-run" });

      expect(await t.merge(branch)).toMatchObject({ result: "applied" });

      const reviewers = [{ type: "User", id: OWNER.id }];
      expect(t.host.settingWrites.map((w) => [w.key.split("environments/")[1], w.body])).toEqual([
        [
          "plan-approval",
          { wait_timer: 0, reviewers, prevent_self_review: false, deployment_branch_policy: null },
        ],
        ["plan", {}],
        ["plan/deployment_protection_rules", { integration_id: APP }],
        [
          "apply-approval",
          { reviewers, prevent_self_review: false, deployment_branch_policy: MAIN_ONLY },
        ],
        ["apply-approval/deployment-branch-policies", { name: "main", type: "branch" }],
        [
          "apply",
          { reviewers: [], prevent_self_review: false, deployment_branch_policy: MAIN_ONLY },
        ],
        ["apply/deployment-branch-policies", { name: "main", type: "branch" }],
      ]);
      expect(await t.ticket()).toBeUndefined();
      expect((await t.facts()).map((e) => [e.name, e.state])).toEqual(ALL.map((e) => [e, "right"]));
    },
  );

  it("GivenNoDeployButAWorkflowOnMainNamingPlan_WhenMerged_ThenTheEnvironmentsAreCreated", async () => {
    const t = await setup({ workflow: PLAN_WORKFLOW });
    expect(await t.merge()).toMatchObject({ result: "applied" });
    expect(t.writes().filter((w) => w.startsWith("PUT"))).toEqual(ALL.map((e) => `PUT ${e}`));
  });

  it.each(["none", "own-workflow"] as const)(
    "GivenA%sProjectWithoutTerraform_WhenMerged_ThenNoneIsCreatedOrRead",
    async (deployKind) => {
      const t = await setup({ deployKind, workflow: "jobs:\n  test:\n    steps: []\n" });
      expect(await t.merge()).toMatchObject({ result: "applied" });
      expect(t.host.settingWrites).toEqual([]);
      expect(t.host.settingReads.some((r) => r.includes("environments/plan"))).toBe(false);
      if (deployKind === "none") expect(await t.facts("none")).toEqual([]);
    },
  );

  it("GivenAllFourExist_WhenMergedAgain_ThenNothingIsWritten", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    await t.merge();
    const before = t.host.settingWrites.length;
    expect(await t.merge()).toMatchObject({ result: "applied" });
    expect(t.host.settingWrites).toHaveLength(before);
  });

  const owner = { reviewers: [{ type: "User", id: OWNER.id }] };
  it.each([
    ["plan-approval", { reviewers: [{ type: "User", id: 9 }] }, [], [], "only required reviewer"],
    ["plan-approval", { ...owner, prevent_self_review: true }, [], [], "self-review"],
    ["plan-approval", owner, [], ["X"], "holds secrets"],
    ["plan-approval", { ...owner, deployment_branch_policy: MAIN_ONLY }, [], [], "some branches"],
    ["plan", {}, [], [], "secrets check"],
    ["apply", { deployment_branch_policy: MAIN_ONLY }, ["main", "dev"], [], "limited to main"],
    ["apply", {}, [], [], "limited to main"],
    ["apply", { ...owner, deployment_branch_policy: MAIN_ONLY }, ["main"], [], "waits for a"],
    ["apply-approval", { deployment_branch_policy: MAIN_ONLY }, ["main"], [], "required reviewer"],
  ] as [string, PutBody, string[], string[], string][])(
    "GivenAnExisting%sWith%j%j%j_WhenMerged_ThenItIsLeftAsItIsAndTheDifferenceReported",
    async (env, body, branches, secrets, says) => {
      const t = await setup({ deployKind: "cloud-run" });
      t.host.environment(env, body, branches, secrets);

      await t.merge();

      expect(t.writes().filter((w) => w.split(/[ /]/)[1] === env)).toEqual([]);
      // The other three are still created.
      expect(t.writes().filter((w) => w.startsWith("PUT"))).toHaveLength(3);
      const ticket = await t.ticket();
      expect(ticket?.body).toContain(`${env} exists and was left as it is, but `);
      expect(ticket?.body).toContain(says);
      expect(ticket?.body).toContain(`https://github.com/${REPO}/settings/environments`);
      const fact = (await t.facts()).find((e) => e.name === env);
      expect(fact).toMatchObject({ state: "needs_andy", detail: expect.stringContaining(says) });
    },
  );

  it("GivenATicketForADifference_WhenItIsFixedAndTheNextPrMerges_ThenTheTicketCloses", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    t.host.environment("apply", {});
    await t.merge();
    expect(await t.ticket()).toBeDefined();
    t.host.environment("apply", { deployment_branch_policy: MAIN_ONLY }, ["main"]);
    expect(await t.merge()).toMatchObject({ result: "applied" });
    expect(await t.ticket()).toBeUndefined();
  });

  it("GivenAnOrganizationOwner_WhenMerged_ThenNoReviewerIsGuessedAndNeedsYouSaysSo", async () => {
    const t = await setup({ deployKind: "cloud-run", owner: { id: 5, type: "Organization" } });

    await t.merge();

    expect(t.writes().filter((w) => w.startsWith("PUT"))).toEqual(["PUT plan", "PUT apply"]);
    const body = (await t.ticket())?.body;
    expect(body).toContain("plan-approval: the repository's owner is an organization");
    expect(body).toContain("apply-approval: the repository's owner is an organization");
    // Made by hand with one person as the reviewer, it counts as right.
    t.host.environment("plan-approval", { reviewers: [{ type: "User", id: 9 }] });
    expect((await t.facts()).map((e) => e.state)).toEqual([
      "right",
      "right",
      "needs_andy",
      "right",
    ]);
  });

  it("GivenACreateRefused_WhenMerged_ThenNeedsYouNamesItAndThePermissionAndTheRestIsCreated", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    t.host.writeAnswers.set(`${REPO}#environments/apply-approval`, {
      status: 403,
      data: { message: "Resource not accessible by integration" },
    });

    expect(await t.merge()).toMatchObject({ result: "refused" });

    const body = (await t.ticket())?.body;
    expect(body).toContain(
      "apply-approval: create it: HTTP 403 (Resource not accessible by integration)",
    );
    expect(body).toContain("Administration: Read and write");
    expect(t.writes()).toContain("PUT apply");
  });

  const SECOND_WRITES = [
    [
      "plan",
      "plan/deployment_protection_rules",
      "add its secrets check",
      "lacks the App's secrets",
    ],
    ["apply", "apply/deployment-branch-policies", "limit it to main", "isn't limited to main"],
    [
      "apply-approval",
      "apply-approval/deployment-branch-policies",
      "limit it to main",
      "isn't limited to main",
    ],
  ] as const;

  it.each(SECOND_WRITES)(
    "GivenOneFailedAnswerWhileCompleting%s_WhenMerged_ThenItIsTriedAgainAndFinished",
    async (env, path) => {
      const t = await setup({ deployKind: "cloud-run" });
      t.host.failing.set(`environments/${path}`, { times: 1 });
      expect(await t.merge()).toMatchObject({ result: "applied" });
      expect(t.writes().filter((w) => w === `POST ${path}`)).toHaveLength(2);
      expect((await t.facts()).find((e) => e.name === env)?.state).toBe("right");
    },
  );

  it.each(SECOND_WRITES)(
    "Given%sLeftHalfMade_WhenTheNextPrMerges_ThenItIsLeftToAndyUntilHeFinishesIt",
    async (env, path, what, differs) => {
      const t = await setup({ deployKind: "cloud-run" });
      t.host.failing.set(`environments/${path}`, { times: 3 });
      await t.merge();
      expect((await t.ticket())?.body).toContain(
        `${env}: created, but the App couldn't ${what}: HTTP 502. It won't change it again: finish it in the browser`,
      );

      const before = t.host.settingWrites.length;
      await t.merge();
      expect(t.host.settingWrites).toHaveLength(before);
      const body = (await t.ticket())?.body;
      expect(body).toContain(`${env} exists and was left as it is, but it ${differs}`);

      // GitHub works again: Andy adds the rule in the browser, and the next merge closes the ticket.
      await t.host.writeRepoSetting(
        REPO,
        "POST",
        `environments/${path}`,
        env === "plan" ? { integration_id: APP } : { name: "main", type: "branch" },
      );
      expect(await t.merge()).toMatchObject({ result: "applied" });
      expect(await t.ticket()).toBeUndefined();
    },
  );

  it("GivenAWriteThatWentThroughButAnsweredAnError_WhenReadBack_ThenItCountsAsCreated", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    const path = "environments/plan/deployment_protection_rules";
    t.host.failing.set(path, { times: 3, stored: true });
    expect(await t.merge()).toMatchObject({ result: "applied" });
    expect(await t.ticket()).toBeUndefined();
  });

  it("GivenGitHubStoresSomethingElse_WhenReadBack_ThenNeedsYouSaysWhat", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    const real = t.host.environment.bind(t.host);
    t.host.environment = (env, body, ...rest) =>
      real(env, env === "plan-approval" ? {} : body, ...rest);

    expect(await t.merge()).toMatchObject({ result: "failed" });
    expect((await t.ticket())?.body).toContain(
      "plan-approval: GitHub didn't store it as asked: the repository's owner isn't its only required reviewer",
    );
  });

  it("GivenTheReadBackFails_WhenMerged_ThenNeedsYouSaysWhich", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    const real = t.host.environment.bind(t.host);
    t.host.environment = (env, ...rest) => {
      real(env, ...rest);
      if (env === "apply") t.host.put("environments/apply/secrets?per_page=100", null, 500);
    };
    await t.merge();
    expect((await t.ticket())?.body).toContain("apply: read apply's secret names: HTTP 500");
  });

  it("GivenNoAppId_WhenMerged_ThenPlanIsNotCreatedWithoutItsSecretsCheck", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    await t.merge("baseline/abc1234", null);
    expect(t.writes()).not.toContain("PUT plan");
    expect((await t.ticket())?.body).toContain("plan: the App's id is unknown");
  });

  it("GivenTheOwnerCantBeRead_WhenMerged_ThenNothingIsCreatedAndNeedsYouSaysWhy", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    t.host.put("", {}, 502);
    await t.merge();
    expect(t.host.settingWrites).toEqual([]);
    expect((await t.ticket())?.body).toContain("read the repository: HTTP 502");
  });
});

describe("readTerraformFacts (AI-1483)", () => {
  it("GivenNothingCreatedYet_WhenRead_ThenTheAppCreatesThemAndNothingIsWritten", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    expect((await t.facts()).every((e) => e.state === "app_creates")).toBe(true);
    expect(t.host.settingWrites).toEqual([]);
  });

  it("GivenASecretAWorkflowReads_WhenNobodySetIt_ThenItIsNamedUntilTheEnvironmentOrRepoHasIt", async () => {
    const t = await setup({ workflow: PLAN_WORKFLOW });
    await t.merge();
    const missing = async () => (await t.facts()).find((e) => e.name === "plan")?.missingSecrets;
    expect(await missing()).toEqual(["TF_VAR_X"]);
    t.host.put("actions/secrets?per_page=100", { secrets: [{ name: "TF_VAR_X" }] });
    expect(await missing()).toEqual([]);
    t.host.put("actions/secrets?per_page=100", { secrets: [] });
    t.host.put("environments/plan/secrets?per_page=100", { secrets: [{ name: "TF_VAR_X" }] });
    expect(await missing()).toEqual([]);
  });

  it("GivenARefusedRead_WhenRead_ThenItThrowsNamingWhat", async () => {
    const t = await setup({ deployKind: "cloud-run" });
    t.host.put("environments/plan", null, 403);
    await expect(t.facts()).rejects.toThrow("read environment plan: HTTP 403");
  });
});
