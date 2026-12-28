// AI-1282: the Claude token setup script against a fake GitHub that keeps state between calls.
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { APP_SLUG, parseArgs, repoSecretVerdict, setup } from "./claude-token.mjs";

const REPO = "o/r";
const APP = { id: 42, slug: APP_SLUG };
const TOKEN = "sk-ant-" + "a".repeat(30);
const NEW = "sk-ant-" + "b".repeat(30);
const b64 = (s) => Buffer.from(s).toString("base64");
const GOOD_WORKFLOW = [
  "jobs:",
  "  a:",
  "    environment: review",
  "    steps:",
  "      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
].join("\n");
const BARE_WORKFLOW = [
  "jobs:",
  "  bare:",
  "    steps:",
  "      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
].join("\n");

/** A repo fully set up by hand except for what `over` changes. */
function github(over = {}) {
  const s = {
    repoSecret: true,
    envs: {
      agent: { secret: true, ruled: true, branches: ["main"] },
      review: { secret: true, ruled: true },
    },
    workflow: GOOD_WORKFLOW,
    writes: [],
    ...over,
  };
  const ok = (data = {}) => ({ status: 200, data });
  const none = { status: 404, data: null };
  const api = (method, path, body) => {
    const p = path.replace(`repos/${REPO}`, "");
    if (method !== "GET") s.writes.push(`${method} ${p}`);
    let m;
    if (p === "") return ok({ default_branch: "main" });
    if (p.startsWith("/contents/.github/workflows?")) return ok([{ name: "w.yml", type: "file" }]);
    if (p.startsWith("/contents/.github/workflows/w.yml")) return ok({ content: b64(s.workflow) });
    if (p === "/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN") {
      if (method === "DELETE") {
        s.repoSecret = false;
        return { status: 204, data: null };
      }
      return s.repoSecret ? ok() : none;
    }
    if ((m = /^\/environments\/([\w-]+)(.*)$/.exec(p))) {
      const [, name, rest] = m;
      const env = s.envs[name];
      if (rest === "") {
        if (method === "PUT") {
          s.envs[name] = { ...env, secret: env?.secret ?? false, ruled: env?.ruled ?? false };
          s.envs[name].custom = Boolean(body?.deployment_branch_policy?.custom_branch_policies);
          return ok();
        }
        if (!env) return none;
        return ok({
          deployment_branch_policy: env.branches ? { custom_branch_policies: true } : null,
        });
      }
      if (!env) return none;
      if (rest === "/deployment-branch-policies") {
        if (method === "POST") (env.branches ??= []).push(body.name);
        return ok({
          branch_policies: (env.branches ?? []).map((n) => ({ name: n, type: "branch" })),
        });
      }
      if (rest === "/secrets/CLAUDE_CODE_OAUTH_TOKEN") return env.secret ? ok() : none;
      if (rest === "/deployment_protection_rules") {
        if (method === "POST") {
          expect(body).toEqual({ integration_id: APP.id });
          env.ruled = true;
          return { status: 201, data: {} };
        }
        return ok({ custom_deployment_protection_rules: env.ruled ? [{ app: APP }] : [] });
      }
      if (rest === "/deployment_protection_rules/apps")
        return ok({ available_custom_deployment_protection_rule_integrations: [APP] });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const logs = [];
  const io = {
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    platform: "linux",
    interactive: over.interactive ?? false,
    log: (l) => logs.push(l),
    setSecret: (repo, name, value, env) => {
      s.writes.push(`secret ${env ?? "repo"} ${value === NEW ? "new" : "old"}`);
      if (env) s.envs[env].secret = true;
    },
    keychainRead: () => TOKEN,
    setupToken: () => true,
    askHidden: async () => NEW,
    ask: async () => "n",
  };
  return { s, api, io, logs };
}

describe("claude-token setup", () => {
  it("GivenAFreshRepo_WhenRun_ThenEnvironmentsAndRulesAreSetAndTheRepoSecretIsKept", async () => {
    const g = github({ envs: {} });
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(0);
    expect(g.s.envs.agent).toMatchObject({ secret: true, ruled: true, branches: ["main"] });
    expect(g.s.envs.review).toMatchObject({ secret: true, ruled: true, custom: false });
    expect(g.s.repoSecret).toBe(true);
    expect(g.logs.at(-1)).toMatch(
      /^Done: .*just changed agent, review.*Next: .*run `pnpm claude-token` again/,
    );
  });

  it("GivenEverythingInPlace_WhenRun_ThenOnlyTheRepoSecretIsDeleted", async () => {
    const g = github();
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(0);
    expect(g.s.writes).toEqual(["DELETE /actions/secrets/CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("GivenTheRepoSecretGone_WhenRunAgain_ThenNothingIsWritten", async () => {
    const g = github({ repoSecret: false });
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(0);
    expect(g.s.writes).toEqual([]);
    expect(g.logs.at(-1)).toMatch(/no repo secret/);
  });

  it("GivenAJobReadingTheTokenBare_WhenRun_ThenTheRepoSecretIsKept", async () => {
    const g = github({ workflow: BARE_WORKFLOW });
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(1);
    expect(g.s.repoSecret).toBe(true);
    expect(g.logs.at(-1)).toMatch(/w\.yml: bare/);
  });

  it("GivenAFreshRepoWithABareJob_WhenRun_ThenItExits1NamingTheJob", async () => {
    const g = github({ envs: {}, workflow: BARE_WORKFLOW });
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(1);
    expect(g.logs.at(-1)).toMatch(/kept.*w\.yml: bare/);
  });

  it("GivenOnlyTheReviewRuleMissing_WhenRun_ThenItIsAddedAndTheRepoSecretWaits", async () => {
    const g = github();
    g.s.envs.review.ruled = false;
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(0);
    expect(g.s.writes).toEqual(["POST /environments/review/deployment_protection_rules"]);
  });

  it("GivenAPreviewCheckEnvironmentWithNoRule_WhenRun_ThenTheAppIsAddedAndTheRepoSecretStillGoes", async () => {
    // AI-1311: preview-check gets agent's rule, but isn't one of the removal checks (RULED).
    const g = github();
    g.s.envs["preview-check"] = { secret: true, ruled: false };
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(0);
    expect(g.s.envs["preview-check"].ruled).toBe(true);
    expect(g.s.writes).toEqual([
      "POST /environments/preview-check/deployment_protection_rules",
      "DELETE /actions/secrets/CLAUDE_CODE_OAUTH_TOKEN",
    ]);
  });

  it("GivenNoPreviewCheckEnvironment_WhenRun_ThenItIsNotCreated", async () => {
    const g = github({ envs: {} });
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: false })).toBe(0);
    expect(g.s.envs["preview-check"]).toBeUndefined();
    expect(g.s.writes.some((w) => w.includes("preview-check"))).toBe(false);
  });

  it("GivenRotateWithTheOldTokenExported_WhenRun_ThenEveryCopyGetsANewOneAndTheRepoSecretStays", async () => {
    const g = github({ interactive: true });
    g.s.envs["preview-check"] = { secret: true, ruled: true };
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: true })).toBe(0);
    expect(g.s.writes).toEqual([
      "secret agent new",
      "secret review new",
      "secret preview-check new",
      "secret repo new",
    ]);
    expect(g.logs.at(-1)).toMatch(/^Done: .*just changed the token/);
  });

  it("GivenRotateAfterSetup_WhenRun_ThenEnvironmentsAreReplacedAndNoRepoSecretIsMade", async () => {
    const g = github({ interactive: true, repoSecret: false });
    expect(await setup({ api: g.api, io: g.io, repo: REPO, rotate: true })).toBe(0);
    expect(g.s.writes).toEqual(["secret agent new", "secret review new"]);
  });

  it("GivenRotateWithNoTerminal_WhenRun_ThenItStopsBeforeAnyWrite", async () => {
    const g = github();
    await expect(setup({ api: g.api, io: g.io, repo: REPO, rotate: true })).rejects.toThrow(
      /needs a terminal; nothing changed/,
    );
    expect(g.s.writes).toEqual([]);
  });

  it("GivenTheAppNotOffered_WhenRun_ThenItFailsNamingTheRunbookStep", async () => {
    const g = github();
    g.s.envs.agent.ruled = false;
    const api = (m, p, b) =>
      p.endsWith("/apps")
        ? { status: 200, data: { available_custom_deployment_protection_rule_integrations: [] } }
        : g.api(m, p, b);
    await expect(setup({ api, io: g.io, repo: REPO, rotate: false })).rejects.toThrow(/§14/);
  });
});

describe("claude-token args and verdict", () => {
  it("GivenArgs_WhenParsed_ThenRepoAndRotateAreRead", () => {
    expect(parseArgs([])).toMatchObject({ repo: "albernhagen/andy-intelligence", rotate: false });
    expect(parseArgs(["a/b", "--rotate"])).toMatchObject({ repo: "a/b", rotate: true });
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument/);
  });

  it("GivenNoRepoSecret_WhenJudged_ThenNothingToRemove", () => {
    expect(repoSecretVerdict({ repoSecret: "absent", changed: [], bare: [] })).toEqual({
      remove: false,
      reason: "already gone",
    });
  });
});
