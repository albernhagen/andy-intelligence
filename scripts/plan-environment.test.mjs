// AI-1280: the plan environment script against a fake GitHub that keeps state between calls.
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { APP_SLUG } from "./claude-token.mjs";
import { PLAN_SECRETS, parseArgs, setUp, tfvarsValues } from "./plan-environment.mjs";

const REPO = "o/r";
const APP = { id: 42, slug: APP_SLUG };
const b64 = (s) => Buffer.from(s).toString("base64");
const NAMED = "jobs:\n  plan:\n    environment: plan\n    steps: []\n";
const VALUES = { allowed_emails: '["a@example.com"]', alert_email: "a@example.com" };

function github(over = {}) {
  const s = {
    env: null, // { secrets: Set, ruled }
    repoSecrets: new Set(["TF_VAR_ALLOWED_EMAILS", "TF_VAR_ALERT_EMAIL"]),
    agentSecrets: new Set(),
    workflow: NAMED,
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
    if (p.startsWith("/contents/.github/workflows/terraform-plan.yml"))
      return s.workflow === null ? none : ok({ content: b64(s.workflow) });
    if ((m = /^\/actions\/secrets\/(\w+)$/.exec(p))) {
      if (method === "DELETE") {
        s.repoSecrets.delete(m[1]);
        return { status: 204, data: null };
      }
      return s.repoSecrets.has(m[1]) ? ok() : none;
    }
    if ((m = /^\/environments\/agent\/secrets\/(\w+)$/.exec(p)))
      return s.agentSecrets.has(m[1]) ? ok() : none;
    if (p === "/environments/plan") {
      if (method === "PUT") {
        expect(body).toEqual({});
        s.env ??= { secrets: new Set(), ruled: false };
        return ok();
      }
      return s.env ? ok() : none;
    }
    if ((m = /^\/environments\/plan\/secrets\/(\w+)$/.exec(p)))
      return s.env?.secrets.has(m[1]) ? ok() : none;
    if (p === "/environments/plan/deployment_protection_rules") {
      if (method === "POST") {
        s.env.ruled = true;
        return { status: 201, data: {} };
      }
      return ok({ custom_deployment_protection_rules: s.env.ruled ? [{ app: APP }] : [] });
    }
    if (p === "/environments/plan/deployment_protection_rules/apps")
      return ok({ available_custom_deployment_protection_rule_integrations: [APP] });
    throw new Error(`unexpected ${method} ${path}`);
  };
  const logs = [];
  const io = {
    env: over.ioEnv ?? {},
    log: (l) => logs.push(l),
    setSecret: (repo, name, value, env) => {
      s.writes.push(`secret ${env} ${name}`);
      if (env === "plan") s.env.secrets.add(name);
      if (env === "agent") s.agentSecrets.add(name);
    },
  };
  return { s, api, io, logs };
}

describe("plan environment setup", () => {
  it("GivenAFreshRepo_WhenRun_ThenThePlanEnvironmentIsSetAndTheRepoCopiesGo", () => {
    const g = github();
    const r = setUp({ api: g.api, io: g.io, repo: REPO, values: VALUES });
    expect(r).toEqual({ code: 0, planReady: true });
    expect(g.s.env.ruled).toBe(true);
    expect([...g.s.env.secrets].sort()).toEqual(["TF_VAR_ALERT_EMAIL", "TF_VAR_ALLOWED_EMAILS"]);
    expect(g.s.repoSecrets.size).toBe(0);
    // Optional secrets with no value are skipped, never written empty.
    expect(g.s.writes.filter((w) => w.startsWith("secret"))).toHaveLength(2);
  });

  it("GivenEverythingDone_WhenRunAgain_ThenNothingIsWritten", () => {
    const g = github();
    setUp({ api: g.api, io: g.io, repo: REPO, values: VALUES });
    const writes = g.s.writes.length;
    expect(setUp({ api: g.api, io: g.io, repo: REPO, values: {} })).toEqual({
      code: 0,
      planReady: true,
    });
    expect(g.s.writes.length).toBe(writes);
  });

  it("GivenARequiredValueMissing_WhenRun_ThenTheRepoCopiesStayAndItSaysWhich", () => {
    const g = github();
    const r = setUp({ api: g.api, io: g.io, repo: REPO, values: { alert_email: "a@x" } });
    expect(r).toEqual({ code: 1, planReady: false });
    expect(g.s.repoSecrets.has("TF_VAR_ALLOWED_EMAILS")).toBe(true);
    expect(g.logs.join("\n")).toContain("lacks TF_VAR_ALLOWED_EMAILS");
  });

  it("GivenMainsWorkflowNamesNoEnvironment_WhenRun_ThenTheRepoCopiesStayAndNothingIsApplied", () => {
    const g = github({ workflow: "jobs:\n  plan:\n    steps: []\n" });
    const r = setUp({ api: g.api, io: g.io, repo: REPO, values: VALUES });
    expect(r).toEqual({ code: 1, planReady: false });
    expect(g.s.repoSecrets.size).toBe(2);
  });

  it("GivenARepoLevelApiKey_WhenAgentLacksItAndNoValue_ThenItIsKept", () => {
    const g = github({ repoSecrets: new Set(["ANTHROPIC_API_KEY"]) });
    const r = setUp({ api: g.api, io: g.io, repo: REPO, values: VALUES });
    expect(r.code).toBe(1);
    expect(r.planReady).toBe(true);
    expect(g.s.repoSecrets.has("ANTHROPIC_API_KEY")).toBe(true);
  });

  it("GivenARepoLevelApiKey_WhenItsValueIsExported_ThenItMovesToAgent", () => {
    const g = github({
      repoSecrets: new Set(["ANTHROPIC_API_KEY", "AGENT_EVALS_ANTHROPIC_API_KEY"]),
      ioEnv: { ANTHROPIC_API_KEY: "sk-ant-api-x" },
    });
    expect(setUp({ api: g.api, io: g.io, repo: REPO, values: VALUES }).code).toBe(0);
    expect(g.s.agentSecrets.has("ANTHROPIC_API_KEY")).toBe(true);
    expect(g.s.repoSecrets.size).toBe(0);
  });
});

describe("tfvarsValues", () => {
  it("GivenSingleLineEntries_WhenRead_ThenStringsLoseQuotesAndListsStay", () => {
    const text = [
      'allowed_emails = ["a@example.com"]  # me',
      'alert_email    = "a@example.com"',
      "email_enabled = true",
      "managed = {",
      '  x = "y"',
      "}",
    ].join("\n");
    expect(tfvarsValues(text)).toMatchObject({
      allowed_emails: '["a@example.com"]',
      alert_email: "a@example.com",
      email_enabled: "true",
    });
    expect(tfvarsValues(text).managed).toBeUndefined();
    expect(tfvarsValues(text).x).toBeUndefined();
  });

  it("GivenEachPlanSecret_WhenListed_ThenItMatchesTheWorkflow", () => {
    expect(PLAN_SECRETS.map((s) => s.name)).toEqual([
      "TF_VAR_ALLOWED_EMAILS",
      "TF_VAR_ALERT_EMAIL",
      "TF_VAR_EMAIL_ENABLED",
      "TF_VAR_EMAIL_FROM",
      "TF_VAR_EMAIL_TO",
    ]);
  });

  it("GivenArguments_WhenParsed_ThenRepoAndNoApplyAreRead", () => {
    expect(parseArgs(["x/y", "--no-apply"])).toMatchObject({ repo: "x/y", apply: false });
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown argument/);
  });
});
