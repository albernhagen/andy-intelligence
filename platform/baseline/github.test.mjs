import { describe, expect, it } from "vitest";
import {
  applySections,
  checkSections,
  diffValues,
  dropStaleChecks,
  normalizeRuleset,
  UNREADABLE,
} from "./github.mjs";
import { configFor, loadConfig } from "./baseline.mjs";

const REPO = "albernhagen/scratch";
const config = loadConfig();

/** In-memory GitHub: GET routes answer from `state`; writes are recorded and update `state`. */
function fakeGitHub(state) {
  const writes = [];
  const gh = async (method, path, body) => {
    if (method !== "GET") {
      writes.push({ method, path, body });
      const handler = state.onWrite?.[`${method} ${path}`];
      if (handler) handler(body);
      return { status: method === "POST" ? 201 : 200, data: {} };
    }
    const route = state.routes[path];
    if (route === undefined) return { status: 404, data: { message: "Not Found" } };
    return typeof route === "function" ? route() : route;
  };
  return { gh, writes };
}

/** Live state that matches the baseline exactly. */
function compliant() {
  const ruleset = {
    id: 7,
    name: "protect-main",
    ...config.ruleset,
    rules: [...config.ruleset.rules].reverse(),
  };
  return {
    routes: {
      [`repos/${REPO}`]: {
        status: 200,
        data: {
          ...config.repo,
          security_and_analysis: {
            secret_scanning: { status: "enabled" },
            secret_scanning_push_protection: { status: "enabled" },
          },
        },
      },
      [`repos/${REPO}/vulnerability-alerts`]: { status: 204, data: null },
      [`repos/${REPO}/automated-security-fixes`]: {
        status: 200,
        data: { enabled: true, paused: false },
      },
      [`repos/${REPO}/private-vulnerability-reporting`]: { status: 200, data: { enabled: true } },
      [`repos/${REPO}/code-scanning/default-setup`]: {
        status: 200,
        data: { state: "not-configured" },
      },
      [`repos/${REPO}/actions/permissions`]: { status: 200, data: config.actions.permissions },
      [`repos/${REPO}/actions/permissions/workflow`]: {
        status: 200,
        data: config.actions.workflow,
      },
      [`repos/${REPO}/labels/security-accepted`]: {
        status: 200,
        data: { ...config.labels[0], color: "b60205" },
      },
      [`repos/${REPO}/labels/review-accepted`]: { status: 200, data: config.labels[1] },
      [`repos/${REPO}/rulesets?includes_parents=false`]: {
        status: 200,
        data: [
          { id: 7, name: "protect-main" },
          { id: 8, name: "protect-release-tags" },
          { id: 9, name: "create-release-tags" },
        ],
      },
      [`repos/${REPO}/rulesets/7`]: { status: 200, data: ruleset },
      [`repos/${REPO}/rulesets/8`]: { status: 200, data: { id: 8, ...config.tags } },
      [`repos/${REPO}/rulesets/9`]: { status: 200, data: { id: 9, ...config.tagCreate } },
    },
  };
}

const ALL = ["repo", "security", "actions", "labels", "ruleset", "tags", "tag-create"];

describe("diffValues", () => {
  it("GivenExtraLiveFields_WhenDiffed_ThenIgnored", () => {
    expect(diffValues({ a: 1 }, { a: 1, b: 2 })).toEqual([]);
  });

  it("GivenADifferentLeaf_WhenDiffed_ThenPathReported", () => {
    expect(diffValues({ a: { b: [1, 2] } }, { a: { b: [1, 3] } })).toEqual([
      { setting: "a.b[1]", want: 2, have: 3 },
    ]);
  });

  it("GivenAMissingLiveField_WhenDiffed_ThenUnreadable", () => {
    expect(diffValues({ a: 1 }, {})).toEqual([{ setting: "a", want: 1, have: UNREADABLE }]);
  });
});

describe("normalizeRuleset", () => {
  it("GivenChecksInAnyOrder_WhenNormalized_ThenSameResult", () => {
    const shuffled = {
      ...config.ruleset,
      rules: config.ruleset.rules
        .map((r) =>
          r.type === "required_status_checks"
            ? {
                ...r,
                parameters: {
                  ...r.parameters,
                  required_status_checks: [...r.parameters.required_status_checks].reverse(),
                },
              }
            : r,
        )
        .reverse(),
    };
    expect(normalizeRuleset(shuffled)).toEqual(normalizeRuleset(config.ruleset));
  });
});

describe("checkSections", () => {
  it("GivenACompliantRepo_WhenChecked_ThenEverySectionOk", async () => {
    const { gh } = fakeGitHub(compliant());
    const results = await checkSections(gh, REPO, config, ALL);
    expect(results.map((r) => [r.section, r.status])).toEqual(ALL.map((s) => [s, "ok"]));
  });

  it("GivenASettingChangedByHand_WhenChecked_ThenDriftNamesIt", async () => {
    const state = compliant();
    state.routes[`repos/${REPO}/actions/permissions/workflow`] = {
      status: 200,
      data: { ...config.actions.workflow, default_workflow_permissions: "write" },
    };
    const results = await checkSections(gh(state), REPO, config, ["actions"]);
    expect(results[0].status).toBe("drift");
    expect(results[0].diffs).toEqual([
      { setting: "workflow.default_workflow_permissions", want: "read", have: "write" },
    ]);
  });

  it("GivenARemovedRequiredCheck_WhenChecked_ThenRulesetDrift", async () => {
    const state = compliant();
    const live = JSON.parse(JSON.stringify(state.routes[`repos/${REPO}/rulesets/7`].data));
    const rsc = live.rules.find((r) => r.type === "required_status_checks");
    rsc.parameters.required_status_checks = rsc.parameters.required_status_checks.filter(
      (c) => c.context !== "security-review",
    );
    state.routes[`repos/${REPO}/rulesets/7`] = { status: 200, data: live };
    const [result] = await checkSections(gh(state), REPO, config, ["ruleset"]);
    expect(result.status).toBe("drift");
  });

  it("GivenNoRuleset_WhenChecked_ThenMissing", async () => {
    const state = compliant();
    state.routes[`repos/${REPO}/rulesets?includes_parents=false`] = { status: 200, data: [] };
    const [result] = await checkSections(gh(state), REPO, config, ["ruleset"]);
    expect(result.diffs).toEqual([{ setting: "", want: "present", have: "missing" }]);
  });

  it("GivenANonAdminToken_WhenSecurityChecked_ThenUnreadableNotDrift", async () => {
    const state = compliant();
    state.routes[`repos/${REPO}/vulnerability-alerts`] = { status: 403, data: {} };
    const [result] = await checkSections(gh(state), REPO, config, ["security"]);
    expect(result.status).toBe("unreadable");
  });
});

describe("source-only checks", () => {
  const SOURCE = "albernhagen/andy-intelligence";
  const checksOf = (ruleset) =>
    ruleset.rules
      .find((r) => r.type === "required_status_checks")
      .parameters.required_status_checks.map((c) => c.context);

  /** Live ruleset as on the source repo (with `firestore-suite`); bypass_actors hidden, as for a non-admin token. */
  function sourceRepo() {
    const state = compliant();
    // The source's own ruleset: no managed-only checks (`e2e`, AI-490).
    const own = configFor(config, REPO, REPO).ruleset;
    const live = { ...state.routes[`repos/${REPO}/rulesets/7`].data, rules: own.rules };
    delete live.bypass_actors;
    state.routes[`repos/${REPO}/rulesets/7`] = { status: 200, data: live };
    return state;
  }

  it("GivenTheSourceRepo_WhenChecked_ThenNoRequiredCheckDrift", async () => {
    const [result] = await checkSections(gh(sourceRepo()), REPO, configFor(config, REPO, REPO), [
      "ruleset",
    ]);
    expect(result.status).toBe("unreadable");
    expect(result.diffs.map((d) => d.setting)).toEqual(["bypass_actors"]);
  });

  it("GivenAManagedRepoWithoutTheCheck_WhenChecked_ThenOk", async () => {
    const managed = configFor(config, REPO, SOURCE);
    const state = compliant();
    state.routes[`repos/${REPO}/rulesets/7`] = {
      status: 200,
      data: { id: 7, ...managed.ruleset },
    };
    const [result] = await checkSections(gh(state), REPO, managed, ["ruleset"]);
    expect(result.status).toBe("ok");
  });

  it("GivenAManagedRepoWithoutARuleset_WhenApplied_ThenCreatedWithoutSourceOnlyChecks", async () => {
    const state = compliant();
    state.routes[`repos/${REPO}/rulesets?includes_parents=false`] = { status: 200, data: [] };
    const { gh, writes } = fakeGitHub(state);
    await applySections(gh, REPO, configFor(config, REPO, SOURCE), ["ruleset"]);
    expect(writes).toHaveLength(1);
    expect(checksOf(writes[0].body)).not.toContain("firestore-suite");
    expect(checksOf(writes[0].body)).toContain("check");
  });
});

describe("applySections", () => {
  it("GivenACompliantRepo_WhenApplied_ThenNoWrites", async () => {
    const { gh, writes } = fakeGitHub(compliant());
    await applySections(gh, REPO, config, ALL);
    expect(writes).toEqual([]);
  });

  it("GivenAMissingLabelAndRuleset_WhenApplied_ThenCreated", async () => {
    const state = compliant();
    delete state.routes[`repos/${REPO}/labels/review-accepted`];
    state.routes[`repos/${REPO}/rulesets?includes_parents=false`] = { status: 200, data: [] };
    const { gh, writes } = fakeGitHub(state);
    await applySections(gh, REPO, config, ["labels", "ruleset"]);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST repos/${REPO}/labels`,
      `POST repos/${REPO}/rulesets`,
    ]);
    expect(writes[0].body.name).toBe("review-accepted");
  });

  it("GivenNoTagRulesets_WhenApplied_ThenOnlyAdminsMayCreateMoveOrDeleteVTags", async () => {
    const state = compliant();
    state.routes[`repos/${REPO}/rulesets?includes_parents=false`] = {
      status: 200,
      data: [{ id: 7, name: "protect-main" }],
    };
    const { gh, writes } = fakeGitHub(state);
    await applySections(gh, REPO, config, ["ruleset", "tags", "tag-create"]);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `POST repos/${REPO}/rulesets`,
      `POST repos/${REPO}/rulesets`,
    ]);
    const [protect, create] = writes.map((w) => w.body);
    for (const body of [protect, create]) {
      expect(body).toMatchObject({ target: "tag", enforcement: "active" });
      expect(body.conditions.ref_name.include).toEqual(["refs/tags/v*"]);
      expect(body.bypass_actors).toEqual([
        { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
      ]);
    }
    expect(protect.rules.map((r) => r.type).sort()).toEqual([
      "deletion",
      "non_fast_forward",
      "update",
    ]);
    expect(create.rules.map((r) => r.type)).toEqual(["creation"]);
  });

  it("GivenTheSourceAndTheAppId_WhenConfigured_ThenTheAppMayOnlyCreateTags", () => {
    // ADR-0168: the App bypasses `creation` on the source only; move and delete stay admin-only.
    const app = { actor_id: 42, actor_type: "Integration", bypass_mode: "always" };
    const source = configFor(config, REPO, REPO, { tagAppId: 42 });
    expect(source.tagCreate.bypass_actors).toContainEqual(app);
    expect(source.tags.bypass_actors).not.toContainEqual(app);
    expect(source.ruleset.bypass_actors).not.toContainEqual(app);
    const managed = configFor(config, REPO, "albernhagen/source", { tagAppId: 42 });
    expect(managed.tagCreate.bypass_actors).not.toContainEqual(app);
    expect(() => configFor(config, REPO, REPO, { tagAppId: -1 })).toThrow(/bad App id/);
  });

  it("GivenAlertsOffAndFixesOff_WhenApplied_ThenAlertsEnabledFirst", async () => {
    const state = compliant();
    state.routes[`repos/${REPO}/vulnerability-alerts`] = { status: 404, data: {} };
    state.routes[`repos/${REPO}/automated-security-fixes`] = {
      status: 200,
      data: { enabled: false },
    };
    const { gh, writes } = fakeGitHub(state);
    await applySections(gh, REPO, config, ["security"]);
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual([
      `PUT repos/${REPO}/vulnerability-alerts`,
      `PUT repos/${REPO}/automated-security-fixes`,
    ]);
  });
});

function gh(state) {
  return fakeGitHub(state).gh;
}

describe("protect-main kept kinds (ADR-0124, AI-217)", () => {
  const rule = (type) => config.ruleset.rules.find((r) => r.type === type).parameters;

  it("GivenTheRuleset_WhenPullRequestRuleRead_ThenCodeOwnerApprovalOnlyOnOwnedPaths", () => {
    // Zero approvals, so the App still merges non-kept PRs. Code-owner review stays set, but
    // GitHub did not enforce it on a PR authored by the only code owner (AI-380); the gate and
    // merge_pr refuse kept paths in code. Requiring 1 approval would block every App merge.
    expect(rule("pull_request")).toMatchObject({
      require_code_owner_review: true,
      required_approving_review_count: 0,
    });
  });

  it("GivenTheRuleset_WhenBypassActorsRead_ThenOnlyTheAdminRoleOnPullRequests", () => {
    // No Integration (GitHub App) bypass: the App never skips the ruleset's rules.
    expect(config.ruleset.bypass_actors).toEqual([
      { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" },
    ]);
  });

  it("GivenTheRuleset_WhenStatusChecksRead_ThenUpToDateBranchesNotRequired", () => {
    // ADR-0144: GitHub does not require a PR to be up to date with main.
    expect(rule("required_status_checks").strict_required_status_checks_policy).toBe(false);
  });
});

describe("project baseline config (AI-585)", () => {
  const SOURCE = "albernhagen/andy-intelligence";
  const checksOf = (ruleset) =>
    ruleset.rules
      .find((r) => r.type === "required_status_checks")
      .parameters.required_status_checks.map((c) => c.context);
  const project = {
    droppedChecks: ["e2e"],
    rulesOff: ["protect-release-tags/update"],
    rulesKeptLocal: ["protect-main/pull_request"],
  };

  it("GivenAnOffWorkflowAndAnOffRule_WhenConfigured_ThenItsCheckAndTheRuleAreLeftOut", () => {
    const managed = configFor(config, REPO, SOURCE, { project });
    expect(checksOf(managed.ruleset)).not.toContain("e2e");
    expect(checksOf(managed.ruleset)).toContain("check");
    expect(managed.tags.rules.map((r) => r.type)).not.toContain("update");
    expect(managed.tags.rules.map((r) => r.type)).toContain("deletion");
    expect(checksOf(configFor(config, REPO, SOURCE).ruleset)).toContain("e2e");
  });

  it("GivenAKeptLocalRule_WhenApplied_ThenTheRepoKeepsItsOwnVersionAndTheRestIsWritten", async () => {
    const managed = configFor(config, REPO, SOURCE, { project });
    const state = compliant();
    const base = configFor(config, REPO, SOURCE).ruleset;
    const own = { type: "pull_request", parameters: { required_approving_review_count: 2 } };
    const live = {
      id: 7,
      ...base,
      rules: [...base.rules.filter((r) => r.type !== "pull_request"), own],
    };
    state.routes[`repos/${REPO}/rulesets/7`] = { status: 200, data: live };
    const { gh, writes } = fakeGitHub(state);
    const [result] = await checkSections(gh, REPO, managed, ["ruleset"]);
    // Only the dropped e2e check differs; the repo's own pull_request rule is not drift.
    expect(result.diffs.map((d) => d.setting).join(" ")).not.toMatch(/required_approving/);
    await applySections(gh, REPO, managed, ["ruleset"]);
    expect(writes).toHaveLength(1);
    const written = writes[0].body;
    expect(written.rules.find((r) => r.type === "pull_request")).toEqual(own);
    expect(checksOf(written)).not.toContain("e2e");
  });

  it("GivenAKeptLocalRuleTheRepoLacks_WhenApplied_ThenItIsNotAdded", async () => {
    const managed = configFor(config, REPO, SOURCE, { project });
    const state = compliant();
    state.routes[`repos/${REPO}/rulesets?includes_parents=false`] = { status: 200, data: [] };
    const { gh, writes } = fakeGitHub(state);
    await applySections(gh, REPO, managed, ["ruleset"]);
    expect(writes[0].body.rules.map((r) => r.type)).not.toContain("pull_request");
  });
});

describe("dropStaleChecks", () => {
  const checksOf = (ruleset) =>
    ruleset.rules
      .find((r) => r.type === "required_status_checks")
      .parameters.required_status_checks.map((c) => c.context);
  const live = (checks) => ({
    routes: {
      [`repos/${REPO}/rulesets?includes_parents=false`]: {
        status: 200,
        data: [{ id: 7, name: "protect-main" }],
      },
      [`repos/${REPO}/rulesets/7`]: {
        status: 200,
        data: {
          id: 7,
          name: "protect-main",
          rules: [
            { type: "deletion" },
            {
              type: "required_status_checks",
              parameters: {
                strict_required_status_checks_policy: false,
                required_status_checks: checks.map((context) => ({ context, integration_id: 1 })),
              },
            },
          ],
        },
      },
    },
  });

  it("GivenOldCheckNamesStillRequired_WhenDropped_ThenOnlyThoseGoAndNothingElseChanges", async () => {
    const { gh, writes } = fakeGitHub(live(["actionlint", "trufflehog", "security-review"]));
    const dropped = await dropStaleChecks(gh, REPO, "protect-main", ["check", "security-review"]);
    expect(dropped).toEqual(["actionlint", "trufflehog"]);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe(`repos/${REPO}/rulesets/7`);
    expect(Object.keys(writes[0].body)).toEqual(["rules"]);
    expect(writes[0].body.rules[0]).toEqual({ type: "deletion" });
    expect(checksOf(writes[0].body)).toEqual(["security-review"]);
  });

  it("GivenEveryRequiredCheckKept_WhenDropped_ThenNoWrite", async () => {
    const { gh, writes } = fakeGitHub(live(["security-review"]));
    expect(await dropStaleChecks(gh, REPO, "protect-main", ["security-review", "check"])).toEqual(
      [],
    );
    expect(writes).toEqual([]);
  });

  it("GivenNoCheckLeft_WhenDropped_ThenTheNewChecksAreRequiredSoMainNeverHasNone", async () => {
    const { gh, writes } = fakeGitHub(live(["actionlint"]));
    expect(await dropStaleChecks(gh, REPO, "protect-main", ["check", "scans"])).toEqual([
      "actionlint",
    ]);
    const rule = writes[0].body.rules.find((r) => r.type === "required_status_checks");
    expect(rule.parameters.required_status_checks).toEqual([
      { context: "check", integration_id: 1 },
      { context: "scans", integration_id: 1 },
    ]);
  });

  it("GivenNoCheckLeftAndNoneToKeep_WhenDropped_ThenTheEmptyRuleGoes", async () => {
    const { gh, writes } = fakeGitHub(live(["actionlint"]));
    await dropStaleChecks(gh, REPO, "protect-main", []);
    expect(writes[0].body.rules).toEqual([{ type: "deletion" }]);
  });

  it("GivenNoSuchRuleset_WhenDropped_ThenNoWrite", async () => {
    const state = live([]);
    state.routes[`repos/${REPO}/rulesets?includes_parents=false`] = { status: 200, data: [] };
    const { gh, writes } = fakeGitHub(state);
    expect(await dropStaleChecks(gh, REPO, "protect-main", [])).toEqual([]);
    expect(writes).toEqual([]);
  });
});
