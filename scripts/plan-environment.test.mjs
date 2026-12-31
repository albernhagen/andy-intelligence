// AI-1280: the plan environment script against a fake GitHub that keeps state between calls.
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_SLUG } from "./claude-token.mjs";
import { PLAN_SECRETS, parseArgs, setUp, tfvarsValues } from "./plan-environment.mjs";

const REPO = "o/r";
const APP = { id: 42, slug: APP_SLUG };
const b64 = (s) => Buffer.from(s).toString("base64");
const NAMED = "jobs:\n  plan:\n    environment: plan\n    steps: []\n";
const VALUES = { allowed_emails: '["a@example.com"]', alert_email: "a@example.com" };

/** An environment as GitHub answers it, from the settings a PUT sent. */
const stored = ({ reviewers, prevent_self_review, deployment_branch_policy }) => ({
  deployment_branch_policy,
  protection_rules: [
    {
      type: "required_reviewers",
      prevent_self_review,
      reviewers: reviewers.map(({ type, id }) => ({ type, reviewer: { id } })),
    },
  ],
});

function github(over = {}) {
  const s = {
    me: { id: 7, login: "O" },
    approval: null, // plan-approval, as GitHub answers it
    approvalSecrets: 0,
    keeps: {}, // what GitHub stores instead of what was sent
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
    if (p === "user") return ok(s.me);
    if (p === "/environments/plan-approval") {
      if (method === "PUT") s.approval = { ...stored(body), ...s.keeps };
      return s.approval ? ok(s.approval) : none;
    }
    if (p === "/environments/plan-approval/secrets") return ok({ total_count: s.approvalSecrets });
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

// AI-1451: where a PR's plan run waits for Andy.
describe("plan-approval environment", () => {
  const go = (g) => setUp({ api: g.api, io: g.io, repo: REPO, values: VALUES });
  const approvalWrites = (g) => g.s.writes.filter((w) => w.endsWith("plan-approval"));

  it("GivenNoEnvironment_WhenRun_ThenTheOwnerIsItsOnlyReviewerAndASecondRunWritesNothing", () => {
    const g = github();
    expect(go(g).code).toBe(0);
    expect(g.s.approval).toEqual(
      stored({
        reviewers: [{ type: "User", id: 7 }],
        prevent_self_review: false,
        deployment_branch_policy: null,
      }),
    );
    // No secret is ever written to it.
    expect(g.s.writes.filter((w) => w.startsWith("secret plan-approval"))).toEqual([]);
    go(g);
    expect(approvalWrites(g)).toHaveLength(1);
  });

  it("GivenOneGitHubMadeWithNoRule_WhenRun_ThenTheReviewerIsSet", () => {
    const g = github({ approval: { protection_rules: [], deployment_branch_policy: null } });
    go(g);
    expect(g.s.approval.protection_rules[0].reviewers).toEqual([
      { type: "User", reviewer: { id: 7 } },
    ]);
  });

  it("GivenGitHubStoredSomethingElse_WhenReadBack_ThenItThrowsBeforeAnythingElse", () => {
    const rule = (over) => ({
      type: "required_reviewers",
      prevent_self_review: false,
      reviewers: [{ type: "User", reviewer: { id: 7 } }],
      ...over,
    });
    const reviewer = (id, type = "User") => ({ type, reviewer: { id } });
    const cases = [
      { keeps: { protection_rules: [] } },
      { keeps: { protection_rules: [rule({ reviewers: [reviewer(8)] })] } },
      { keeps: { protection_rules: [rule({ reviewers: [reviewer(7), reviewer(8)] })] } },
      { keeps: { protection_rules: [rule({ reviewers: [reviewer(7, "Team")] })] } },
      { keeps: { protection_rules: [rule({ prevent_self_review: true })] } },
      { keeps: { protection_rules: [rule(), { type: "wait_timer", wait_timer: 5 }] } },
      { keeps: { deployment_branch_policy: { custom_branch_policies: true } } },
      { approvalSecrets: 1 },
    ];
    for (const over of cases) {
      const g = github(over);
      expect(() => go(g), JSON.stringify(over)).toThrow(/plan-approval isn't right/);
      expect(g.s.writes).toEqual(["PUT /environments/plan-approval"]);
    }
  });

  it("GivenGhSignedInAsSomeoneElse_WhenRun_ThenNothingIsWritten", () => {
    const g = github({ me: { id: 8, login: "someone" } });
    expect(() => go(g)).toThrow(/sign in as o/);
    expect(g.s.writes).toEqual([]);
  });
});

// AI-1451: the workflow's side, as its file's shape.
describe("terraform-plan.yml", () => {
  const text = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../.github/workflows/terraform-plan.yml"),
    "utf8",
  );
  const code = text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  const job = (name) =>
    code.split(/^ {2}(?=[\w-]+:$)/m).find((part) => part.startsWith(`${name}:`)) ?? "";
  const condition = (name) =>
    /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(job(name))[1].replace(/\s+/g, " ").trim();
  /** A job's `if`, run as JavaScript: GitHub's operators and these contexts read the same. */
  const runs = (name, { event, fork = false, actor = "o", approval = "skipped" }) =>
    new Function(
      "github",
      "vars",
      "needs",
      "cancelled",
      `return ${condition(name).replaceAll("needs.plan-approval", 'needs["plan-approval"]')}`,
    )(
      {
        event_name: event,
        actor,
        repository: REPO,
        event: {
          pull_request: {
            head: { repo: { full_name: event === "pull_request" && !fork ? REPO : "" } },
          },
        },
      },
      { GCP_WIF_PROVIDER: "x" },
      { "plan-approval": { result: approval } },
      () => false,
    );

  it("GivenAPr_WhenItsRunStarts_ThenThePlanStartsOnlyAfterTheApproval", () => {
    const pr = { event: "pull_request" };
    expect(runs("plan-approval", pr)).toBe(true);
    for (const approval of ["skipped", "failure", "cancelled"])
      expect(runs("plan", { ...pr, approval })).toBe(false);
    expect(runs("plan", { ...pr, approval: "success" })).toBe(true);
  });

  it("GivenARunFromMain_WhenItStarts_ThenItWaitsForNoApproval", () => {
    // `schedule` is the weekly security review calling this workflow.
    for (const event of ["workflow_dispatch", "schedule"]) {
      expect(runs("plan-approval", { event })).toBe(false);
      expect(runs("plan", { event })).toBe(true);
    }
  });

  it("GivenAForkOrDependabotPr_WhenItsRunStarts_ThenAndyIsNotAskedAndNothingIsPlanned", () => {
    for (const over of [{ fork: true }, { actor: "dependabot[bot]" }]) {
      const pr = { event: "pull_request", ...over };
      expect(runs("plan-approval", pr)).toBe(false);
      expect(runs("plan", { ...pr, approval: "skipped" })).toBe(false);
    }
  });

  it("GivenTheApprovalJob_WhenRead_ThenItHoldsNoSecretAndNoPermission", () => {
    expect(job("plan-approval")).toMatch(/^ {4}environment: plan-approval\b/m);
    expect(job("plan-approval")).toMatch(/^ {4}permissions: \{\}$/m);
    expect(job("plan-approval")).not.toMatch(/secrets\.|uses:/);
    expect(job("plan")).toMatch(/^ {4}environment: plan$/m);
    expect(job("plan")).toMatch(/^ {4}needs: plan-approval$/m);
    // The merge check knows both checks by their job names (`PLAN_CHECKS` in packages/domain).
    expect(code).not.toMatch(/^ {4}name:/m);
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
