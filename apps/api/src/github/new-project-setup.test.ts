import { readFileSync } from "node:fs";
import { InMemoryCodeHost, InMemoryWorkTracker, type Project } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_FILES } from "../../../../platform/baseline/github.mjs";
import { ADMIN_GRANT_URL, NewProjectSetup, setupNeedsYouTitle } from "./new-project-setup";
import { BASELINE_SOURCE } from "./registration";

const ROOT = new URL("../../../../", import.meta.url);
const WEB = "albernhagen/web";
const KEY = WEB.toLowerCase();
const ENV = "environments/agent";
const POLICIES = `${ENV}/deployment-branch-policies`;
const CUSTOM = { protected_branches: false, custom_branch_policies: true };

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

/** Settings that apply cleanly: the rollout's own logic is tested in settings-rollout.test.ts. */
let configRefs: string[] = [];
let applied = 0;
const settingsOk = {
  configAt: async (ref: string) => {
    configRefs.push(ref);
    return {} as never;
  },
  applyTo: async () => {
    applied += 1;
    return [{ section: "ruleset", status: "ok" as const, diffs: [] }];
  },
};

describe("NewProjectSetup (AI-564)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let project: Project;

  beforeEach(async () => {
    configRefs = [];
    applied = 0;
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    const own = new Map<string, string>();
    for (const f of CONFIG_FILES) {
      const p = `platform/baseline/github/${f}`;
      own.set(p, readFileSync(new URL(p, ROOT), "utf8"));
    }
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), own);
    host.repoFiles.set(KEY, new Map());
    tracker = new InMemoryWorkTracker();
    project = await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
  });

  const setup = () => new NewProjectSetup(host, tracker, { settings: settingsOk });
  const flagged = async () =>
    (await tracker.listTickets(project.id, { needsAttention: true })).filter((t) =>
      t.title.startsWith("New repo setup not finished"),
    );

  it("GivenTheRegistrationPrMerged_WhenSetUp_ThenTheAgentEnvironmentIsCreatedMainOnly", async () => {
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });

    const out = await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toEqual({ repo: WEB, result: "applied", environment: "set" });
    expect(host.settingWrites).toEqual([
      { key: `PUT ${KEY}#${ENV}`, body: { deployment_branch_policy: CUSTOM } },
      { key: `POST ${KEY}#${POLICIES}`, body: { name: "main", type: "branch" } },
      { key: `PUT ${KEY}#environments/review`, body: {} },
      { key: `PUT ${KEY}#environments/preview`, body: {} },
    ]);
    expect(await flagged()).toEqual([]);
  });

  it("GivenAReviewEnvironmentWithRules_WhenSetUp_ThenItIsLeftAsItIs", async () => {
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });
    host.settings.set(`${KEY}#environments/review`, {
      status: 200,
      data: { protection_rules: [] },
    });

    await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(host.settingWrites.map((w) => w.key)).not.toContain(`PUT ${KEY}#environments/review`);
  });

  it("GivenAPreviewEnvironmentAndyChanged_WhenSetUp_ThenItIsLeftAsItIs", async () => {
    // AI-1299: protections Andy added to `preview` stay.
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });
    host.settings.set(`${KEY}#environments/preview`, {
      status: 200,
      data: { protection_rules: [{ type: "wait_timer", wait_timer: 5 }] },
    });

    await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(host.settingWrites.map((w) => w.key)).not.toContain(`PUT ${KEY}#environments/preview`);
  });

  it("GivenThePreviewEnvironmentCreateRefused_WhenSetUp_ThenRefusedNamingIt", async () => {
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });
    host.writeAnswers.set(`${KEY}#environments/preview`, { status: 403, data: null });

    const out = await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "refused" });
    expect(JSON.stringify(out)).toContain("create environment preview: HTTP 403");
  });

  it("GivenABranchNamingAnOlderCommit_WhenSetUp_ThenTheSourcesMainSettingsAreUsed", async () => {
    // A branch name could point at an older, weaker commit, even one on main: never trusted.
    host.commitRanges.set("abc1234...main", {
      status: "ahead",
      commits: [],
      complete: true,
    } as never);

    await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(configRefs).toEqual(["main"]);
  });

  it("GivenAnUpdatePrOnARepoWithoutTheEnvironment_WhenSetUp_ThenOnlyTheEnvironmentIsWritten", async () => {
    // The update merge applies its own settings (AI-577).
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });

    const out = await setup().baselineMerged(project, WEB, "baseline/update-def5678");

    expect(out).toMatchObject({ result: "applied", environment: "set" });
    expect(applied).toBe(0);
  });

  it("GivenTheEnvironmentAlreadyMainOnly_WhenSetUp_ThenNothingIsWritten", async () => {
    host.settings.set(`${KEY}#${ENV}`, {
      status: 200,
      data: { deployment_branch_policy: { custom_branch_policies: true } },
    });
    host.settings.set(`${KEY}#${POLICIES}`, {
      status: 200,
      data: { branch_policies: [{ name: "main", type: "branch" }] },
    });
    host.settings.set(`${KEY}#environments/review`, { status: 200, data: {} });
    host.settings.set(`${KEY}#environments/preview`, { status: 200, data: {} });

    const out = await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "ok" });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenAnEnvironmentWithReviewers_WhenItsBranchRuleIsSet_ThenTheReviewersAreKept", async () => {
    host.settings.set(`${KEY}#${ENV}`, {
      status: 200,
      data: {
        deployment_branch_policy: null,
        protection_rules: [
          {
            type: "required_reviewers",
            prevent_self_review: true,
            reviewers: [{ type: "User", reviewer: { id: 7 } }],
          },
        ],
      },
    });
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });

    await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(host.settingWrites[0]?.body).toEqual({
      reviewers: [{ type: "User", id: 7 }],
      prevent_self_review: true,
      deployment_branch_policy: CUSTOM,
    });
  });

  it("GivenGitHubHasNoEnvironmentsForTheRepo_WhenSetUp_ThenUnsupportedAndNoNeedsYou", async () => {
    host.writeAnswers.set(`${KEY}#${ENV}`, { status: 422, data: null });

    const out = await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "unsupported" });
    expect(await flagged()).toEqual([]);
  });

  it("GivenTheEnvironmentWriteRefused_WhenSetUp_ThenOneNeedsYouNamesTheAdministrationGrant", async () => {
    host.writeAnswers.set(`${KEY}#${ENV}`, { status: 403, data: null });

    const first = await setup().baselineMerged(project, WEB, "baseline/abc1234");
    const again = await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(first).toMatchObject({ result: "refused" });
    expect(again).toMatchObject({
      result: "refused",
      ticket: (first as { ticket: string }).ticket,
    });
    const [ticket, ...rest] = await flagged();
    expect(rest).toEqual([]);
    expect(ticket?.body).toContain("Administration: Read and write");
    expect(ticket?.body).toContain(ADMIN_GRANT_URL);
    expect(ticket?.body).toContain("https://github.com/settings/installations/1");
    expect(ticket?.needsYouReason).toMatchObject({ kind: "system", cause: "todo" });
  });

  it("GivenNoAdminGrantForTheSettings_WhenSetUp_ThenRefusedWithTheRealRollout", async () => {
    // The real settings writer: every read refused (no Administration), as before the grant.
    for (const sub of ["", "actions/permissions", "rulesets?includes_parents=false"]) {
      host.settings.set(`${KEY}#${sub}`, { status: 403, data: null });
    }
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });

    const out = await new NewProjectSetup(host, tracker).baselineMerged(
      project,
      WEB,
      "baseline/abc1234",
    );

    expect(out).toMatchObject({ result: "refused" });
    expect((await flagged()).length).toBe(1);
  });

  it("GivenAnOpenSetupTicket_WhenAnUpdatePrMergesAndAllIsSet_ThenTheTicketIsClosed", async () => {
    host.writeAnswers.set(`${KEY}#${ENV}`, { status: 403, data: null });
    await setup().baselineMerged(project, WEB, "baseline/abc1234");
    host.writeAnswers.delete(`${KEY}#${ENV}`);
    host.settings.set(`${KEY}#${ENV}`, {
      status: 200,
      data: { deployment_branch_policy: { custom_branch_policies: true } },
    });
    host.settings.set(`${KEY}#${POLICIES}`, {
      status: 200,
      data: { branch_policies: [{ name: "main", type: "branch" }] },
    });

    const out = await setup().baselineMerged(project, WEB, "baseline/update-def5678");

    expect(out).toMatchObject({ result: "applied" });
    expect(await flagged()).toEqual([]);
    const all = await tracker.listTickets(project.id);
    expect(all.find((t) => t.title === setupNeedsYouTitle(WEB))?.stage).toBe("done");
  });

  it("GivenARateLimit403_WhenSetUp_ThenFailedNotAMissingPermission", async () => {
    host.writeAnswers.set(`${KEY}#${ENV}`, {
      status: 403,
      data: { message: "You have exceeded a secondary rate limit." },
    });

    const out = await setup().baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "failed", error: expect.stringContaining("rate limit") });
    expect((await flagged())[0]?.body).not.toContain("Administration");
  });

  it("GivenARateLimitAndARealRefusal_WhenSetUp_ThenTheMissingPermissionIsStillNamed", async () => {
    host.writeAnswers.set(`${KEY}#${ENV}`, {
      status: 403,
      data: { message: "Resource not accessible by integration" },
    });
    // The real settings writer: its first read is rate-limited.
    host.settings.set(`${KEY}#`, {
      status: 403,
      data: { message: "You have exceeded a secondary rate limit." },
    });

    const out = await new NewProjectSetup(host, tracker).baselineMerged(
      project,
      WEB,
      "baseline/abc1234",
    );

    expect(out).toMatchObject({ error: expect.stringContaining("rate limit") });
    expect(out).toMatchObject({ result: "refused" });
    expect((await flagged())[0]?.body).toContain("Administration: Read and write");
  });

  it("GivenTwoReposOneRefused_WhenTheOtherIsSetUp_ThenTheRefusedOnesTicketStaysOpen", async () => {
    const API = "albernhagen/api";
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB), repo(API)]);
    host.settings.set(`${API.toLowerCase()}#${POLICIES}`, {
      status: 200,
      data: { branch_policies: [] },
    });
    host.writeAnswers.set(`${KEY}#${ENV}`, { status: 403, data: null });

    await setup().baselineMerged(project, WEB, "baseline/abc1234");
    const other = await setup().baselineMerged(project, API, "baseline/abc1234");

    expect(other).toMatchObject({ result: "applied" });
    expect((await flagged()).map((t) => t.title)).toEqual([setupNeedsYouTitle(WEB)]);
  });

  it("GivenASectionUnreadableForAnotherReason_WhenSetUp_ThenFailedNotAPermission", async () => {
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });
    const settings = {
      configAt: async () => ({}) as never,
      applyTo: async () => [
        {
          section: "actions",
          status: "unreadable" as const,
          diffs: [],
          error: "actions: HTTP 502",
        },
      ],
    };

    const out = await new NewProjectSetup(host, tracker, { settings }).baselineMerged(
      project,
      WEB,
      "baseline/abc1234",
    );

    expect(out).toMatchObject({ result: "failed" });
    expect((await flagged())[0]?.body).not.toContain("Administration");
  });

  it("GivenSettingsRefusedAtRegistration_WhenAnUpdatePrRetries_ThenSettingsRunAgainBeforeTheTicketCloses", async () => {
    host.settings.set(`${KEY}#${POLICIES}`, { status: 200, data: { branch_policies: [] } });
    let refuse = true;
    const settings = {
      configAt: async () => ({}) as never,
      applyTo: async () => {
        applied += 1;
        return [
          refuse
            ? {
                section: "ruleset",
                status: "unreadable" as const,
                diffs: [],
                error: "rulesets: HTTP 403",
              }
            : { section: "ruleset", status: "ok" as const, diffs: [] },
        ];
      },
    };
    const run = (ref: string) =>
      new NewProjectSetup(host, tracker, { settings }).baselineMerged(project, WEB, ref);

    expect(await run("baseline/abc1234")).toMatchObject({ result: "refused" });
    // Still refused on the retry: the ticket stays open although the environment exists now.
    host.settings.set(`${KEY}#${ENV}`, {
      status: 200,
      data: { deployment_branch_policy: { custom_branch_policies: true } },
    });
    host.settings.set(`${KEY}#${POLICIES}`, {
      status: 200,
      data: { branch_policies: [{ name: "main", type: "branch" }] },
    });
    expect(await run("baseline/update-def5678")).toMatchObject({ result: "refused" });
    expect((await flagged()).length).toBe(1);
    refuse = false;
    expect(await run("baseline/update-0a1b2c3")).toMatchObject({ result: "applied" });
    expect(applied).toBe(3);
    expect(await flagged()).toEqual([]);
  });

  it("GivenASetUpRepo_WhenAnUpdatePrMerges_ThenOnlyTheTokenEnvironmentsAreChecked", async () => {
    // AI-1274: repos set up before `review` and the secrets check rule get them here.
    host.settings.set(`${KEY}#${ENV}`, {
      status: 200,
      data: { deployment_branch_policy: { custom_branch_policies: true } },
    });
    host.settings.set(`${KEY}#${POLICIES}`, {
      status: 200,
      data: { branch_policies: [{ name: "main", type: "branch" }] },
    });

    const out = await setup().baselineMerged(project, WEB, "baseline/update-def5678");

    expect(out).toMatchObject({ result: "applied", environment: "set" });
    expect(applied).toBe(0); // the settings are the update merge's own job
    expect(host.settingWrites).toEqual([
      { key: `PUT ${KEY}#environments/review`, body: {} },
      { key: `PUT ${KEY}#environments/preview`, body: {} },
    ]);
  });

  it.each([
    [WEB, "feature/x"],
    [BASELINE_SOURCE, "baseline/abc1234"],
  ])("GivenTheMerge%s %s_WhenSeen_ThenSkippedWithNoReadOrWrite", async (name, ref) => {
    const out = await setup().baselineMerged(project, name, ref);

    expect(out).toMatchObject({ result: "skipped" });
    expect(host.settingReads).toEqual([]);
    expect(host.settingWrites).toEqual([]);
  });
});

describe("NewProjectSetup secrets check rule (AI-1273)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let project: Project;
  const RULES = (env: string) => `environments/${env}/deployment_protection_rules`;

  beforeEach(async () => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(WEB)]);
    tracker = new InMemoryWorkTracker();
    project = await tracker.createProject({ name: "Web", key: "WEB", repos: [WEB] });
    host.settings.set(`${KEY}#${ENV}`, {
      status: 200,
      data: { deployment_branch_policy: { custom_branch_policies: true } },
    });
    host.settings.set(`${KEY}#${POLICIES}`, {
      status: 200,
      data: { branch_policies: [{ name: "main", type: "branch" }] },
    });
    host.settings.set(`${KEY}#environments/review`, { status: 200, data: {} });
    host.settings.set(`${KEY}#environments/preview`, { status: 200, data: {} });
  });

  const setup = (appId: string | null) =>
    new NewProjectSetup(host, tracker, { settings: settingsOk, appId: async () => appId });

  it("GivenNoRuleOnAnyEnvironment_WhenSetUp_ThenTheAppIsAddedToEach", async () => {
    for (const env of ["agent", "review", "preview"]) {
      host.settings.set(`${KEY}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [{ app: { id: 7 } }] },
      });
    }

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "set" });
    expect(host.settingWrites).toEqual([
      { key: `POST ${KEY}#${RULES("agent")}`, body: { integration_id: 42 } },
      { key: `POST ${KEY}#${RULES("review")}`, body: { integration_id: 42 } },
      { key: `POST ${KEY}#${RULES("preview")}`, body: { integration_id: 42 } },
    ]);
  });

  it("GivenAPreviewCheckEnvironmentWithAndysRule_WhenSetUp_ThenTheAppIsAddedAndHisRuleKept", async () => {
    // AI-1311: preview-check holds the model credential, so it gets the same rule as agent.
    host.settings.set(`${KEY}#environments/preview-check`, { status: 200, data: {} });
    for (const env of ["agent", "review"]) {
      host.settings.set(`${KEY}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [{ app: { id: 42 } }] },
      });
    }
    host.settings.set(`${KEY}#${RULES("preview-check")}`, {
      status: 200,
      data: { custom_deployment_protection_rules: [{ app: { id: 7 } }] },
    });

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "set" });
    // Only a POST adding the App: the environment and Andy's rule (App 7) are left as they are.
    expect(host.settingWrites).toEqual([
      { key: `POST ${KEY}#${RULES("preview-check")}`, body: { integration_id: 42 } },
    ]);
  });

  it("GivenNoPreviewCheckEnvironment_WhenSetUp_ThenItIsNeitherCreatedNorRuled", async () => {
    for (const env of ["agent", "review"]) {
      host.settings.set(`${KEY}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [{ app: { id: 42 } }] },
      });
    }

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "ok" });
    expect(host.settingWrites).toEqual([]);
    expect(host.settingReads).not.toContain(`${KEY}#${RULES("preview-check")}`);
  });

  it("GivenThePreviewCheckReadRefused_WhenSetUp_ThenRefusedNamingIt", async () => {
    host.settings.set(`${KEY}#environments/preview-check`, { status: 403, data: null });

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "refused" });
    expect(JSON.stringify(out)).toContain("read environment preview-check: HTTP 403");
  });

  it("GivenTheAppAlreadyListed_WhenSetUp_ThenNothingIsWritten", async () => {
    for (const env of ["agent", "review", "preview"]) {
      host.settings.set(`${KEY}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [{ app: { id: 42 } }] },
      });
    }

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "ok" });
    expect(host.settingWrites).toEqual([]);
  });

  it("GivenNoAppId_WhenSetUp_ThenTheRuleStepIsSkipped", async () => {
    const out = await setup(null).baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "applied", environment: "ok" });
    expect(host.settingReads.some((r) => r.includes("deployment_protection_rules"))).toBe(false);
  });

  it("GivenTheRulesReadRefused_WhenSetUp_ThenRefusedNamingTheStep", async () => {
    host.settings.set(`${KEY}#${RULES("agent")}`, { status: 403, data: null });

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "refused" });
    expect(JSON.stringify(out)).toContain("agent's protection rules: HTTP 403");
  });

  it.each([404, 422])(
    "GivenNoCustomRulesOnTheRepo%s_WhenSetUp_ThenAppliedWithoutTheRule",
    async (status) => {
      host.settings.set(`${KEY}#${RULES("agent")}`, { status, data: null });
      host.settings.set(`${KEY}#${RULES("review")}`, { status, data: null });
      host.settings.set(`${KEY}#${RULES("preview")}`, { status, data: null });

      const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

      expect(out).toMatchObject({ result: "applied", environment: "ok" });
    },
  );

  it("GivenTheRuleWriteAnswers422_WhenSetUp_ThenFailedNamingTheStep", async () => {
    for (const env of ["agent", "review", "preview"]) {
      host.settings.set(`${KEY}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [] },
      });
    }
    host.writeAnswers.set(`${KEY}#${RULES("agent")}`, { status: 422, data: null });

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(out).toMatchObject({ result: "failed" });
    expect(JSON.stringify(out)).toContain("add the secrets check to agent: HTTP 422");
  });

  it("GivenOnlyPreviewUnsupported_WhenSetUp_ThenItIsLoggedAndTheRestIsApplied", async () => {
    // AI-1299: GitHub refusing `preview`'s rule (unsupported plan) doesn't stop the setup.
    for (const env of ["agent", "review"]) {
      host.settings.set(`${KEY}#${RULES(env)}`, {
        status: 200,
        data: { custom_deployment_protection_rules: [] },
      });
    }
    host.settings.set(`${KEY}#${RULES("preview")}`, { status: 422, data: null });
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => logs.push(line));

    const out = await setup("42").baselineMerged(project, WEB, "baseline/abc1234");
    spy.mockRestore();

    expect(out).toMatchObject({ result: "applied", environment: "set" });
    expect(host.settingWrites.map((w) => w.key)).toEqual([
      `POST ${KEY}#${RULES("agent")}`,
      `POST ${KEY}#${RULES("review")}`,
    ]);
    expect(
      logs.some((l) => l.includes("secrets check rule unsupported") && l.includes("preview")),
    ).toBe(true);
  });

  it("GivenOnlyAgentListed_WhenSetUpAgainAfterAFailure_ThenOnlyTheOthersAreWritten", async () => {
    host.settings.set(`${KEY}#${RULES("agent")}`, {
      status: 200,
      data: { custom_deployment_protection_rules: [{ app: { id: 42 } }] },
    });
    host.settings.set(`${KEY}#${RULES("preview")}`, {
      status: 200,
      data: { custom_deployment_protection_rules: [{ app: { id: 7 } }] },
    });
    host.settings.set(`${KEY}#${RULES("review")}`, {
      status: 200,
      data: { custom_deployment_protection_rules: [] },
    });

    await setup("42").baselineMerged(project, WEB, "baseline/abc1234");

    expect(host.settingWrites).toEqual([
      { key: `POST ${KEY}#${RULES("review")}`, body: { integration_id: 42 } },
      { key: `POST ${KEY}#${RULES("preview")}`, body: { integration_id: 42 } },
    ]);
  });
});
