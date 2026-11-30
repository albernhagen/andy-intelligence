import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createPr,
  ensureAgentEnvironment,
  ensureReviewerToken,
  headLine,
  keptProtections,
  landPr,
  mergePr,
  onboardExit,
  openPr,
  repoReadiness,
  summarizeChecks,
  tokenSource,
  waitForChecks,
  waitForMerge,
} from "./onboard.mjs";

const starter = {
  pkg: {
    packageManager: "pnpm@10.28.0",
    scripts: { prepare: "test -e .git || exit 0; lefthook install" },
    devDependencies: { lefthook: "^2.2.2" },
  },
  nvmrc: "24\n",
};
const none = () => false;

/** A fake `ghApi`: `routes` maps "METHOD path" to a response or a list of them (one per call). */
function fakeApi(routes) {
  const calls = [];
  const api = (method, path, body) => {
    calls.push({ method, path, body });
    const r = routes[`${method} ${path}`];
    if (r === undefined) throw new Error(`unexpected ${method} ${path}`);
    return Array.isArray(r) ? (r.length > 1 ? r.shift() : r[0]) : r;
  };
  return { api, calls };
}

/** A fake clock: sleep moves time on. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms), log: () => {} };
}

describe("repoReadiness", () => {
  it("GivenABareExistingPackage_WhenReadied_ThenFillsWhatCanBeInferredAndListsTheRest", () => {
    const pkg = JSON.stringify({
      name: "medi",
      devDependencies: { typescript: "^5.6.0", vitest: "^5.0.5", eslint: "^10.0.0" },
    });
    const r = repoReadiness(pkg, none, starter);
    const out = JSON.parse(r.packageJson);
    expect(out.packageManager).toBe("pnpm@10.28.0");
    expect(out.scripts).toMatchObject({
      lint: "eslint .",
      typecheck: "tsc --noEmit",
      test: "vitest run",
      prepare: starter.pkg.scripts.prepare,
    });
    expect(out.devDependencies).toMatchObject({
      lefthook: "^2.2.2",
      "@vitest/coverage-v8": "^5.0.5",
    });
    expect(r.writes).toEqual([{ path: ".nvmrc", content: "24\n" }]);
    expect(r.missing).toEqual(["script build: CI runs `pnpm build`"]);
  });

  it("GivenAReadyPackage_WhenReadied_ThenUnchanged", () => {
    const pkg = `${JSON.stringify(
      {
        packageManager: "pnpm@10.28.0",
        scripts: { lint: "a", typecheck: "b", test: "c", build: "d", prepare: "lefthook install" },
        devDependencies: { lefthook: "^2", vitest: "^5", "@vitest/coverage-v8": "^5" },
      },
      null,
      2,
    )}\n`;
    const r = repoReadiness(pkg, () => true, starter);
    expect(r).toEqual({ packageJson: null, writes: [], added: [], missing: [] });
  });

  it("GivenNoToolsAndAnotherPackageManager_WhenReadied_ThenListsWhatOnlyAndyCanAdd", () => {
    const pkg = JSON.stringify({ packageManager: "npm@10", scripts: { prepare: "husky" } });
    const r = repoReadiness(pkg, () => true, starter);
    expect(r.missing).toEqual([
      "packageManager is npm@10: CI installs with pnpm",
      "script lint: CI runs `pnpm lint`",
      "script typecheck: CI runs `pnpm typecheck`",
      "script test: CI runs `pnpm test`",
      "script build: CI runs `pnpm build`",
      "script prepare: add `lefthook install` so the git hooks install",
      "vitest and @vitest/coverage-v8: CI runs `pnpm test --coverage`",
    ]);
  });

  it("GivenFourSpaceIndent_WhenRewritten_ThenKeepsIt", () => {
    const r = repoReadiness('{\n    "name": "x"\n}\n', none, starter);
    expect(r.packageJson).toMatch(/^\{\n {4}"name"/);
  });
});

describe("baseline PR", () => {
  const pr = { number: 7, html_url: "https://github.com/a/b/pull/7", head: { sha: "abc" } };

  it("GivenAnOpenBaselinePr_WhenLookedUp_ThenFoundByBranch", () => {
    const { api } = fakeApi({
      "GET repos/a/b/pulls?state=open&head=a:baseline/1234567": { status: 200, data: [pr] },
    });
    expect(openPr(api, "a/b", "baseline/1234567")).toEqual({
      number: 7,
      url: "https://github.com/a/b/pull/7",
      sha: "abc",
    });
  });

  it("GivenNoOpenPr_WhenLookedUp_ThenNull", () => {
    const { api } = fakeApi({
      "GET repos/a/b/pulls?state=open&head=a:x": { status: 200, data: [] },
    });
    expect(openPr(api, "a/b", "x")).toBeNull();
  });

  it("GivenARepo_WhenPrCreated_ThenAgainstTheDefaultBranchWithItsUrl", () => {
    const { api, calls } = fakeApi({
      "GET repos/a/b": { status: 200, data: { default_branch: "trunk" } },
      "POST repos/a/b/pulls": { status: 201, data: pr },
    });
    const out = createPr(api, "a/b", { head: "baseline/x", title: "T", body: "B" });
    expect(out.url).toBe("https://github.com/a/b/pull/7");
    expect(calls[1].body).toEqual({ title: "T", head: "baseline/x", base: "trunk", body: "B" });
  });

  it("GivenARefusedCreate_WhenPrCreated_ThenThrows", () => {
    const { api } = fakeApi({
      "GET repos/a/b": { status: 200, data: { default_branch: "main" } },
      "POST repos/a/b/pulls": { status: 422, data: {} },
    });
    expect(() => createPr(api, "a/b", { head: "h", title: "t", body: "b" })).toThrow("HTTP 422");
  });

  it("GivenTheHeadSha_WhenMerged_ThenSquashPinnedToIt", () => {
    const { api, calls } = fakeApi({
      "PUT repos/a/b/pulls/7/merge": { status: 200, data: { merged: true } },
    });
    expect(mergePr(api, "a/b", { number: 7, sha: "abc" })).toBe(true);
    expect(calls[0].body).toEqual({ merge_method: "squash", sha: "abc" });
  });

  it("GivenARefusedMerge_WhenMerged_ThenFalse", () => {
    const { api } = fakeApi({ "PUT repos/a/b/pulls/7/merge": { status: 405, data: {} } });
    expect(mergePr(api, "a/b", { number: 7, sha: "abc" })).toBe(false);
  });
});

describe("checks", () => {
  const runs = (...list) => ({ status: 200, data: { check_runs: list } });
  const path = "GET repos/a/b/commits/abc/check-runs?per_page=100&page=1";

  it("GivenMixedRuns_WhenSummarized_ThenSkippedPassesAndFailuresNamed", () => {
    expect(
      summarizeChecks([
        { name: "check", status: "completed", conclusion: "success" },
        { name: "z", status: "completed", conclusion: "failure" },
        { name: "skip", status: "completed", conclusion: "skipped" },
        { name: "a", status: "completed", conclusion: "cancelled" },
        { name: "run", status: "in_progress", conclusion: null },
      ]),
    ).toEqual({ pending: 1, failed: ["a", "z"], total: 5 });
  });

  it("GivenRunsThatFinish_WhenWaited_ThenPollsUntilDone", async () => {
    const { api, calls } = fakeApi({
      [path]: [
        runs({ name: "check", status: "queued" }),
        runs({ name: "check", status: "completed", conclusion: "success" }),
      ],
    });
    const out = await waitForChecks(api, "a/b", "abc", clock(), { everyMs: 10, settleMs: 20 });
    expect(out).toEqual({ ok: true, failed: [], total: 1 });
    expect(calls).toHaveLength(4); // queued, then green held for 20 ms
  });

  it("GivenAReviewRunAppearsAfterTheFirstGreen_WhenWaited_ThenItsResultCounts", async () => {
    const ok = { name: "check", status: "completed", conclusion: "success" };
    const { api } = fakeApi({
      [path]: [
        runs(ok),
        runs(ok, { name: "security-review", status: "queued" }),
        runs(ok, { name: "security-review", status: "completed", conclusion: "failure" }),
      ],
    });
    const out = await waitForChecks(api, "a/b", "abc", clock(), { everyMs: 10, settleMs: 30 });
    expect(out).toEqual({ ok: false, failed: ["security-review"], total: 2 });
  });

  it("GivenAFailedRun_WhenWaited_ThenNotOk", async () => {
    const { api } = fakeApi({
      [path]: runs({ name: "check", status: "completed", conclusion: "failure" }),
    });
    expect(await waitForChecks(api, "a/b", "abc", clock())).toEqual({
      ok: false,
      failed: ["check"],
      total: 1,
    });
  });

  it("GivenNoRunsEverAppear_WhenWaited_ThenUnverifiedNotPassed", async () => {
    const { api } = fakeApi({ [path]: runs() });
    const out = await waitForChecks(api, "a/b", "abc", clock(), { everyMs: 10, quietMs: 30 });
    expect(out).toEqual({ ok: false, failed: [], total: 0 });
  });

  it("GivenAHeadCommit_WhenDescribed_ThenShaSubjectAndAuthor", () => {
    const { api } = fakeApi({
      "GET repos/a/b/commits/abcdef123": {
        status: 200,
        data: { commit: { message: "Project baseline v1\n\nbody" }, author: { login: "eve" } },
      },
    });
    expect(headLine(api, "a/b", "abcdef123")).toBe("abcdef1 Project baseline v1 (eve)");
  });

  it("GivenOver500Runs_WhenWaited_ThenThrowsInsteadOfJudgingPart", async () => {
    const full = runs(...Array.from({ length: 100 }, () => ({ name: "x", status: "queued" })));
    const routes = {};
    for (let p = 1; p <= 5; p++)
      routes[`GET repos/a/b/commits/abc/check-runs?per_page=100&page=${p}`] = full;
    const { api } = fakeApi(routes);
    await expect(waitForChecks(api, "a/b", "abc", clock())).rejects.toThrow("over 500");
  });

  it("GivenRunsThatNeverFinish_WhenWaited_ThenTimesOut", async () => {
    const { api } = fakeApi({ [path]: runs({ name: "check", status: "queued" }) });
    await expect(
      waitForChecks(api, "a/b", "abc", clock(), { everyMs: 60_000, timeoutMs: 120_000 }),
    ).rejects.toThrow("still running");
  });
});

describe("waitForMerge", () => {
  it("GivenAPrMergedLater_WhenWaited_ThenTrue", async () => {
    const { api } = fakeApi({
      "GET repos/a/b/pulls/7": [
        { status: 200, data: { merged: false, state: "open" } },
        { status: 200, data: { merged: true, state: "closed" } },
      ],
    });
    expect(await waitForMerge(api, "a/b", 7, clock())).toBe(true);
  });

  it("GivenAPrClosedUnmerged_WhenWaited_ThenFalse", async () => {
    const { api } = fakeApi({
      "GET repos/a/b/pulls/7": { status: 200, data: { merged: false, state: "closed" } },
    });
    expect(await waitForMerge(api, "a/b", 7, clock())).toBe(false);
  });
});

describe("ensureReviewerToken", () => {
  const secret = "GET repos/a/b/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN";
  const TOKEN = "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123";

  /** A fake terminal; records secrets set and Keychain writes. */
  function io(over = {}) {
    const set = [];
    const kept = [];
    return {
      set,
      kept,
      env: {},
      platform: "linux",
      interactive: true,
      log: () => {},
      ask: async () => "",
      askHidden: async () => `${TOKEN}\n`,
      setupToken: () => true,
      setSecret: (repo, name, value) => set.push({ repo, name, value }),
      keychainRead: () => null,
      keychainWrite: (t) => kept.push(t),
      ...over,
    };
  }

  it("GivenTheSecretIsSet_WhenEnsured_ThenNothingAsked", async () => {
    const { api } = fakeApi({ [secret]: { status: 200, data: {} } });
    const t = io({ setupToken: () => expect.fail("asked") });
    expect(await ensureReviewerToken(api, "a/b", t)).toBe("present");
    expect(t.set).toEqual([]);
  });

  it("GivenTheTokenInTheEnvironment_WhenEnsured_ThenSetWithoutAsking", async () => {
    const { api } = fakeApi({ [secret]: { status: 404, data: {} } });
    const t = io({
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      setupToken: () => expect.fail("asked"),
    });
    expect(await ensureReviewerToken(api, "a/b", t)).toBe("set");
    expect(t.set).toEqual([{ repo: "a/b", name: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN }]);
  });

  it("GivenAKeychainTokenOnMac_WhenEnsured_ThenUsedAndNotStoredAgain", async () => {
    const { api } = fakeApi({ [secret]: { status: 404, data: {} } });
    const t = io({
      platform: "darwin",
      keychainRead: () => TOKEN,
      setupToken: () => expect.fail("asked"),
    });
    expect(await ensureReviewerToken(api, "a/b", t)).toBe("set");
    expect(t.kept).toEqual([]);
  });

  it("GivenNoTokenOnMac_WhenEnsured_ThenSetupTokenHiddenPromptAndKept", async () => {
    const { api } = fakeApi({ [secret]: { status: 404, data: {} } });
    const t = io({ platform: "darwin" });
    expect(await ensureReviewerToken(api, "a/b", t)).toBe("set");
    expect(t.set[0].value).toBe(TOKEN);
    expect(t.kept).toEqual([TOKEN]);
  });

  it("GivenNoTokenAndNoTerminal_WhenEnsured_ThenMissingAndNothingSet", async () => {
    const { api } = fakeApi({ [secret]: { status: 404, data: {} } });
    const t = io({ interactive: false });
    expect(await ensureReviewerToken(api, "a/b", t)).toBe("missing");
    expect(t.set).toEqual([]);
  });

  it("GivenSomethingNotAToken_WhenPasted_ThenThrowsAndNothingSet", async () => {
    const { api } = fakeApi({ [secret]: { status: 404, data: {} } });
    const t = io({ askHidden: async () => "oops" });
    await expect(ensureReviewerToken(api, "a/b", t)).rejects.toThrow("isn't a Claude token");
    expect(t.set).toEqual([]);
  });

  it("GivenSetupTokenFails_WhenEnsured_ThenThrows", async () => {
    const { api } = fakeApi({ [secret]: { status: 404, data: {} } });
    await expect(ensureReviewerToken(api, "a/b", io({ setupToken: () => false }))).rejects.toThrow(
      "setup-token",
    );
  });
});

describe("repoReadiness with the real starter", () => {
  it("GivenTheStarterTemplate_WhenUsedForDefaults_ThenItHasWhatReadinessCopies", () => {
    const root = new globalThis.URL("../../template/starter/", import.meta.url);
    const pkg = JSON.parse(readFileSync(new globalThis.URL("package.json.template", root), "utf8"));
    const r = repoReadiness("{}", none, {
      pkg,
      nvmrc: readFileSync(new globalThis.URL(".nvmrc", root), "utf8"),
    });
    const out = JSON.parse(r.packageJson);
    expect(out.packageManager).toMatch(/^pnpm@/);
    expect(out.devDependencies.lefthook).toBeTruthy();
    expect(out.scripts.prepare).toContain("lefthook install");
  });
});

describe("ensureAgentEnvironment", () => {
  const base = "repos/a/b/environments/agent";
  const TOKEN = "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123";
  function io(over = {}) {
    const set = [];
    const said = [];
    return {
      set,
      said,
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      platform: "linux",
      interactive: false,
      log: (s) => said.push(s),
      setSecret: (repo, name, value, environment) => set.push({ name, value, environment }),
      ...over,
    };
  }

  it("GivenNoEnvironment_WhenEnsured_ThenCreatedMainOnlyWithTheToken", async () => {
    const { api, calls } = fakeApi({
      [`GET ${base}`]: { status: 404, data: {} },
      [`PUT ${base}`]: { status: 200, data: {} },
      [`GET ${base}/deployment-branch-policies`]: { status: 200, data: { branch_policies: [] } },
      [`POST ${base}/deployment-branch-policies`]: { status: 200, data: {} },
      [`GET ${base}/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: { status: 404, data: {} },
    });
    const t = io();
    expect(await ensureAgentEnvironment(api, "a/b", t)).toBe("set");
    expect(calls.find((c) => c.method === "PUT").body).toEqual({
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    });
    expect(calls.find((c) => c.method === "POST").body).toEqual({ name: "main", type: "branch" });
    expect(t.set).toEqual([
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN, environment: "agent" },
    ]);
  });

  it("GivenADoneEnvironment_WhenEnsured_ThenOkAndNothingWritten", async () => {
    const { api, calls } = fakeApi({
      [`GET ${base}`]: {
        status: 200,
        data: { deployment_branch_policy: { custom_branch_policies: true } },
      },
      [`GET ${base}/deployment-branch-policies`]: {
        status: 200,
        data: { branch_policies: [{ name: "main", type: "branch" }] },
      },
      [`GET ${base}/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: { status: 200, data: {} },
    });
    const t = io({ env: {} });
    expect(await ensureAgentEnvironment(api, "a/b", t)).toBe("ok");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(t.set).toEqual([]);
  });

  it("GivenAnExtraBranchRule_WhenEnsured_ThenKeptAndNamed", async () => {
    const { api } = fakeApi({
      [`GET ${base}`]: {
        status: 200,
        data: { deployment_branch_policy: { custom_branch_policies: true } },
      },
      [`GET ${base}/deployment-branch-policies`]: {
        status: 200,
        data: { branch_policies: [{ name: "main" }, { name: "dev" }] },
      },
      [`GET ${base}/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: { status: 200, data: {} },
    });
    const t = io();
    expect(await ensureAgentEnvironment(api, "a/b", t)).toBe("ok");
    expect(t.said.join("\n")).toContain("also allows dev");
  });

  it("GivenGitHubRefusesEnvironments_WhenEnsured_ThenUnsupported", async () => {
    const { api } = fakeApi({
      [`GET ${base}`]: { status: 404, data: {} },
      [`PUT ${base}`]: { status: 422, data: {} },
    });
    expect(await ensureAgentEnvironment(api, "a/b", io())).toBe("unsupported");
  });

  it("GivenAnotherPutFailure_WhenEnsured_ThenThrows", async () => {
    const { api } = fakeApi({
      [`GET ${base}`]: { status: 404, data: {} },
      [`PUT ${base}`]: { status: 502, data: {} },
    });
    await expect(ensureAgentEnvironment(api, "a/b", io())).rejects.toThrow("HTTP 502");
  });

  it("GivenNoTokenAndNoTerminal_WhenEnsured_ThenMissing", async () => {
    const { api } = fakeApi({
      [`GET ${base}`]: {
        status: 200,
        data: { deployment_branch_policy: { custom_branch_policies: true } },
      },
      [`GET ${base}/deployment-branch-policies`]: {
        status: 200,
        data: { branch_policies: [{ name: "main" }] },
      },
      [`GET ${base}/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: { status: 404, data: {} },
    });
    expect(await ensureAgentEnvironment(api, "a/b", io({ env: {} }))).toBe("missing");
  });
});

describe("tokenSource", () => {
  it("GivenTwoSecretsToSet_WhenAsked_ThenSetupTokenRunsOnce", async () => {
    let runs = 0;
    const source = tokenSource({
      env: {},
      platform: "linux",
      interactive: true,
      log: () => {},
      setupToken: () => ++runs > 0,
      askHidden: async () => "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123",
    });
    expect(await source()).toBe(await source());
    expect(runs).toBe(1);
  });

  it("GivenAMalformedEnvToken_WhenAsked_ThenThrows", async () => {
    const source = tokenSource({ env: { CLAUDE_CODE_OAUTH_TOKEN: "nope" }, platform: "linux" });
    await expect(source()).rejects.toThrow("isn't a Claude token");
  });
});

describe("landPr", () => {
  const pr = { number: 7, url: "https://github.com/a/b/pull/7", sha: "abcdef123" };
  const checksPath = "GET repos/a/b/commits/abcdef123/check-runs?per_page=100&page=1";
  const green = {
    status: 200,
    data: { check_runs: [{ name: "check", status: "completed", conclusion: "success" }] },
  };
  const head = {
    status: 200,
    data: { commit: { message: "Project baseline" }, author: { login: "albernhagen" } },
  };
  const fast = { everyMs: 10, settleMs: 10, quietMs: 20 };
  function io(over = {}) {
    const said = [];
    return { ...clock(), said, log: (s) => said.push(s), interactive: true, limits: fast, ...over };
  }

  it("GivenFailingChecks_WhenLanded_ThenStopsWithTheResumeCommand", async () => {
    const { api } = fakeApi({
      [checksPath]: {
        status: 200,
        data: { check_runs: [{ name: "check", status: "completed", conclusion: "failure" }] },
      },
    });
    const t = io();
    expect(await landPr(api, "a/b", pr, t, "CLI")).toBe(false);
    expect(t.said.join("\n")).toContain("CLI onboard a/b");
  });

  it("GivenGreenChecksAndYes_WhenLanded_ThenMergedAfterShowingTheHead", async () => {
    let asked = "";
    const { api, calls } = fakeApi({
      [checksPath]: green,
      "GET repos/a/b/commits/abcdef123": head,
      "PUT repos/a/b/pulls/7/merge": { status: 200, data: { merged: true } },
    });
    const t = io({ ask: async (q) => ((asked = q), "y") });
    expect(await landPr(api, "a/b", pr, t, "CLI")).toBe(true);
    expect(t.said.join("\n")).toContain("abcdef1 Project baseline (albernhagen)");
    expect(asked).toContain("at that commit");
    expect(calls.at(-1).method).toBe("PUT");
  });

  it("GivenARefusedMerge_WhenLanded_ThenWaitsForAManualMerge", async () => {
    const { api } = fakeApi({
      [checksPath]: green,
      "GET repos/a/b/commits/abcdef123": head,
      "PUT repos/a/b/pulls/7/merge": { status: 405, data: {} },
      "GET repos/a/b/pulls/7": { status: 200, data: { merged: true } },
    });
    expect(await landPr(api, "a/b", pr, io({ ask: async () => "y" }), "CLI")).toBe(true);
  });

  it("GivenNoChecksRan_WhenLanded_ThenNoMergeOfferedAndAClosedPrIsFalse", async () => {
    const { api } = fakeApi({
      [checksPath]: { status: 200, data: { check_runs: [] } },
      "GET repos/a/b/pulls/7": { status: 200, data: { merged: false, state: "closed" } },
    });
    const t = io({ ask: async () => expect.fail("offered a merge") });
    expect(await landPr(api, "a/b", pr, t, "CLI")).toBe(false);
    expect(t.said.join("\n")).toContain("isn't offered");
  });

  it("GivenNoTerminal_WhenLanded_ThenNeverAsksAndWaits", async () => {
    const { api } = fakeApi({
      [checksPath]: green,
      "GET repos/a/b/pulls/7": { status: 200, data: { merged: true } },
    });
    const t = io({ interactive: false, ask: async () => expect.fail("asked") });
    expect(await landPr(api, "a/b", pr, t, "CLI")).toBe(true);
  });
});

describe("onboardExit", () => {
  it("GivenEachOutcome_WhenExiting_ThenFailuresWin", () => {
    const ok = { applied: 0, checked: 0, token: "set", agent: "ok" };
    expect(onboardExit(ok)).toBe(0);
    expect(onboardExit({ ...ok, agent: "unsupported" })).toBe(0);
    expect(onboardExit({ ...ok, token: "missing" })).toBe(1);
    expect(onboardExit({ ...ok, agent: "missing" })).toBe(1);
    expect(onboardExit({ ...ok, checked: 1 })).toBe(1);
    expect(onboardExit({ ...ok, applied: 1 })).toBe(1);
  });
});

describe("keptProtections", () => {
  it("GivenReviewersAndAWaitTimer_WhenKept_ThenResentInThePutShape", () => {
    expect(
      keptProtections({
        can_admins_bypass: false,
        protection_rules: [
          { type: "wait_timer", wait_timer: 5 },
          {
            type: "required_reviewers",
            prevent_self_review: true,
            reviewers: [{ type: "User", reviewer: { id: 42 } }],
          },
          { type: "branch_policy" },
        ],
      }),
    ).toEqual({
      wait_timer: 5,
      reviewers: [{ type: "User", id: 42 }],
      prevent_self_review: true,
      can_admins_bypass: false,
    });
  });

  it("GivenAnEnvironmentWithoutCustomBranches_WhenEnsured_ThenItsProtectionsAreResent", async () => {
    const base = "repos/a/b/environments/agent";
    const { api, calls } = fakeApi({
      [`GET ${base}`]: {
        status: 200,
        data: { protection_rules: [{ type: "wait_timer", wait_timer: 3 }] },
      },
      [`PUT ${base}`]: { status: 200, data: {} },
      [`GET ${base}/deployment-branch-policies`]: {
        status: 200,
        data: { branch_policies: [{ name: "main" }] },
      },
      [`GET ${base}/secrets/CLAUDE_CODE_OAUTH_TOKEN`]: { status: 200, data: {} },
    });
    await ensureAgentEnvironment(api, "a/b", { log: () => {}, env: {} });
    expect(calls.find((c) => c.method === "PUT").body.wait_timer).toBe(3);
  });
});
