// AI-1376: the guided deploy's last step, against a fake GitHub and gcloud that keep state.
import { describe, expect, it } from "vitest";
import { GITHUB_APPLY_STEP } from "./deploy-github-apply.mjs";
import { runSteps } from "./deploy.mjs";

const ROOT = "/repo";
const TFVARS = `${ROOT}/infra/terraform.tfvars`;
const CHECK = "app-tf-check@app-prod.iam.gserviceaccount.com";
const APPLY = "app-tf-apply@app-prod.iam.gserviceaccount.com";
const VARS = {
  GCP_TF_CHECK_SA: CHECK,
  GCP_TF_APPLY_SA: APPLY,
  GCP_TF_STATE_BUCKET: "app-prod-tfstate",
};
const CHOICES = { projectId: "app-prod" };
const EMAIL = "alerts@app.test";
const EDITED = Date.parse("2026-12-30T10:00:00Z");
const ME = { id: 7, login: "andy" };

function world({
  answers = ["y"],
  output = VARS,
  outputError = 'Error: Output "terraform_apply_variables" not found',
  storeReviewer = true,
  git = {},
  interactive = true,
  env = {},
  grantFails = false,
  tfvars = `github_repository = "o/app"\nbilling_account_id = "01ABCD-23EFGH-45IJKL"\nalert_email = "${EMAIL}"\n`,
} = {}) {
  const w = { envs: {}, secrets: {}, vars: {}, bindings: [], writes: [], calls: [], out: [] };
  w.edited = EDITED;
  const ok = (data = {}) => ({ status: 200, data });
  const missing = { status: 404, data: null };
  const environment = (method, name, body) => {
    if (method === "PUT") {
      const e = (w.envs[name] ??= { branches: [{ id: 1, name: "release" }] });
      e.custom = body.deployment_branch_policy.custom_branch_policies;
      e.reviewers = storeReviewer && !w.dropReviewer ? body.reviewers.map((r) => r.id) : [];
      return ok();
    }
    const e = w.envs[name];
    if (!e) return missing;
    const reviewers = e.reviewers.map((id) => ({ reviewer: { id } }));
    return ok({
      deployment_branch_policy: e.custom ? { custom_branch_policies: true } : null,
      protection_rules: reviewers.length ? [{ type: "required_reviewers", reviewers }] : [],
    });
  };
  const branches = (method, name, id, body) => {
    const e = w.envs[name];
    if (!e.custom) return missing;
    if (method === "POST") e.branches.push({ id: e.branches.length + 10, name: body.name });
    if (method === "DELETE") e.branches = e.branches.filter((b) => b.id !== Number(id));
    return ok({ branch_policies: e.branches });
  };
  const variable = (method, name, body) => {
    if (method === "GET") return name in w.vars ? ok({ value: w.vars[name] }) : missing;
    if (method === "DELETE") {
      delete w.vars[name];
      return { status: 204, data: null };
    }
    w.vars[body.name] = body.value;
    return { status: 201, data: null };
  };
  const api = (method, path, body) => {
    if (method !== "GET") w.writes.push(`${method} ${path}`);
    if (w.down && path.includes(w.down)) return { status: 503, data: null };
    if (path === "user") return ok(ME);
    const env = /^repos\/o\/app\/environments\/([\w-]+)(?:\/([\w-]+)(?:\/(\w+))?)?$/.exec(path);
    if (env?.[2] === "deployment-branch-policies") return branches(method, env[1], env[3], body);
    if (env?.[2] === "secrets") {
      const at = w.secrets[env[1]];
      return at ? ok({ updated_at: at }) : missing;
    }
    if (env) return environment(method, env[1], body);
    const v = /^repos\/o\/app\/actions\/variables(?:\/(\w+))?$/.exec(path);
    if (v) return variable(method, v[1], body);
    throw new Error(`unexpected ${method} ${path}`);
  };
  const run = (line, opts) => {
    if (line.startsWith("terraform -chdir=infra output"))
      return output ? { stdout: JSON.stringify(output) } : { status: 1, stderr: outputError };
    if (line.startsWith("gcloud billing accounts get-iam-policy"))
      return { stdout: JSON.stringify({ bindings: w.bindings }) };
    if (line.startsWith("gcloud billing accounts add-iam-policy-binding")) {
      if (grantFails) return { status: 1, stderr: "PERMISSION_DENIED" };
      const [, member, role] = /--member=(\S+) --role=(\S+)/.exec(line);
      w.writes.push(`grant ${role}`);
      w.bindings.push({ role, members: [member] });
      return {};
    }
    if (line.startsWith("gh secret set")) {
      const env = line.split(" ").at(-1);
      w.writes.push(`secret ${env}`);
      w.secrets[env] = "2026-12-30T11:00:00Z";
      w.sent = opts.input;
      return {};
    }
    const g = Object.keys(git).find((k) => line.startsWith(k));
    if (g) return git[g];
    if (line.startsWith("git ")) return {};
    throw new Error(`unexpected ${line}`);
  };
  const files = { [`${ROOT}/infra/main.tf`]: "", [TFVARS]: tfvars };
  w.files = files;
  w.io = {
    interactive,
    env,
    api,
    exec: (cmd, args, opts = {}) => {
      const line = [cmd, ...args].join(" ");
      w.calls.push(line);
      return { status: 0, stdout: "", stderr: "", ...run(line, opts) };
    },
    ask: async (q) => {
      w.out.push(q);
      return answers.shift() ?? "";
    },
    log: (s) => w.out.push(s),
    error: (s) => w.out.push(s),
    readFile: (f) => files[f] ?? null,
    modifiedAt: () => w.edited,
  };
  w.text = () => w.out.join("\n");
  w.go = () => runSteps([GITHUB_APPLY_STEP], { root: ROOT, choices: CHOICES }, w.io);
  return w;
}

describe("the github-apply step", () => {
  it("GivenYes_WhenRun_ThenSetsEverythingWithTheSwitchLast", async () => {
    const w = world();
    expect(await w.go()).toBe(0);
    expect(w.envs.apply).toMatchObject({ reviewers: [], branches: [{ name: "main" }] });
    expect(w.envs["apply-approval"]).toMatchObject({
      reviewers: [ME.id],
      branches: [{ name: "main" }],
    });
    expect(w.sent).toBe(w.files[TFVARS]);
    expect(w.bindings).toEqual([
      { role: "roles/billing.viewer", members: [`serviceAccount:${CHECK}`] },
      { role: "roles/billing.viewer", members: [`serviceAccount:${APPLY}`] },
      { role: "roles/billing.costsManager", members: [`serviceAccount:${APPLY}`] },
    ]);
    expect(w.vars).toEqual(VARS);
    const kinds = w.writes.map((x) => /variables|secret|grant|environments/.exec(x)[0]);
    expect(kinds.filter((k, i) => k !== kinds[i - 1])).toEqual([
      "environments",
      "secret",
      "grant",
      "variables",
    ]);
    expect(Object.keys(w.vars).at(-1)).toBe("GCP_TF_APPLY_SA");
  });

  it("GivenTheTfvarsText_WhenSent_ThenItIsNeverPrintedOrAnArgument", async () => {
    const w = world();
    await w.go();
    expect(w.text()).not.toContain(EMAIL);
    expect(w.text()).not.toContain("01ABCD-23EFGH-45IJKL");
    expect(w.calls.join("\n")).not.toContain(EMAIL);
  });

  it("GivenItIsSetUp_WhenRunAgain_ThenSkippedWithoutAsking", async () => {
    const w = world();
    await w.go();
    const writes = w.writes.length;
    w.out.length = 0;
    expect(await w.go()).toBe(0);
    expect(w.text()).toContain("already done");
    expect(w.writes).toHaveLength(writes);
  });

  it("GivenTfvarsEditedSince_WhenRunAgain_ThenOffersToRefreshTheSecret", async () => {
    const w = world({ answers: ["y", "y"] });
    await w.go();
    w.edited = Date.parse("2026-12-30T10:59:59.900Z");
    expect(
      await GITHUB_APPLY_STEP.check({ root: ROOT, choices: CHOICES, io: w.io, run: w.io.exec }),
    ).toBe(true);
    w.edited = Date.parse("2026-12-30T12:00:00Z");
    const check = await GITHUB_APPLY_STEP.check({
      root: ROOT,
      choices: CHOICES,
      io: w.io,
      run: (cmd, args) => w.io.exec(cmd, args),
    });
    expect(check).toContain("TFVARS_INFRA in apply is older than your infra/terraform.tfvars");
    w.files[TFVARS] += "prod_budget_usd = 50\n";
    w.edited = Date.parse("2026-12-30T10:30:00Z");
    w.secrets = { apply: "2026-12-30T10:15:00Z", "apply-approval": "2026-12-30T10:15:00Z" };
    expect(await w.go()).toBe(0);
    expect(w.sent).toContain("prod_budget_usd = 50");
  });

  it.each([
    ["Andy says no", { answers: ["y", "n"] }, () => {}],
    ["a later check stops it", { answers: ["y"] }, (w) => (w.io.env.TF_VAR_x = "1")],
    ["GitHub drops the rule again", { answers: ["y", "y"] }, (w) => (w.dropReviewer = true)],
  ])("GivenTheReviewerWasRemoved_When%s_ThenAppliesAreTurnedOff", async (_, opts, change) => {
    const w = world(opts);
    await w.go();
    w.envs["apply-approval"].reviewers = [];
    change(w);
    expect(await w.go()).toBe(1);
    expect(w.vars).not.toHaveProperty("GCP_TF_APPLY_SA");
    expect(w.text()).toContain("Turned applies off");
  });

  it("GivenTheReviewerWasRemoved_WhenAndySaysYes_ThenTheRuleAndTheSwitchComeBack", async () => {
    const w = world({ answers: ["y", "y"] });
    await w.go();
    w.envs["apply-approval"].reviewers = [];
    expect(await w.go()).toBe(0);
    expect(w.envs["apply-approval"].reviewers).toEqual([ME.id]);
    expect(w.vars).toEqual(VARS);
  });

  it("GivenGitHubLosesTheRuleWhileSettingUp_WhenItFails_ThenAppliesAreTurnedOff", async () => {
    const w = world({ answers: ["y", "y"] });
    await w.go();
    w.secrets.apply = "2026-12-30T09:00:00Z";
    w.dropReviewer = true;
    expect(await w.go()).toBe(1);
    expect(w.vars).not.toHaveProperty("GCP_TF_APPLY_SA");
  });

  it("GivenGitHubRecreatedTheEnvironmentWithNoRules_WhenAndySaysNo_ThenAppliesAreTurnedOff", async () => {
    const w = world({ answers: ["y", "n"] });
    await w.go();
    w.envs["apply-approval"] = { branches: [], reviewers: [], custom: false };
    expect(await w.go()).toBe(1);
    expect(w.vars).not.toHaveProperty("GCP_TF_APPLY_SA");
    expect(w.text()).toContain("Turned applies off");
  });

  it.each(["environments/apply-approval", "user", "variables/GCP_TF_APPLY_SA"])(
    "GivenAppliesAreOnAndGitHubCantRead_%s_WhenRun_ThenSaysTheyMayStillBeOn",
    async (path) => {
      const w = world();
      await w.go();
      w.down = path;
      expect(await w.go()).toBe(1);
      expect(w.text()).toContain("HTTP 503");
      expect(w.text()).toContain("they are still on, perhaps without your approval");
      expect(w.text()).toContain("gh variable delete GCP_TF_APPLY_SA --repo o/app");
    },
  );

  it("GivenOnlyTheSecretIsOld_WhenAndySaysNo_ThenAppliesStayOn", async () => {
    const w = world({ answers: ["y", "n"] });
    await w.go();
    w.secrets.apply = "2026-12-30T09:00:00Z";
    expect(await w.go()).toBe(1);
    expect(w.vars).toEqual(VARS);
    expect(w.text()).toContain("GitHub applies are still on for o/app");
    expect(w.text()).toContain("gh variable delete GCP_TF_APPLY_SA --repo o/app");
  });

  it.each([
    ["AStrayInput", (w) => (w.io.env.TF_VAR_x = "1")],
    ["NoTerminal", (w) => (w.io.interactive = false)],
  ])("GivenAppliesAreOn_When%sStopsTheStep_ThenItSaysTheyAreStillOn", async (_, change) => {
    const w = world();
    await w.go();
    w.secrets.apply = "2026-12-30T09:00:00Z";
    change(w);
    expect(await w.go()).toBe(1);
    expect(w.text()).toContain("GitHub applies are still on for o/app");
  });

  it.each([
    ["AnotherProjectsAccount", { GCP_TF_APPLY_SA: "app-tf-apply@evil.iam.gserviceaccount.com" }],
    ["AnotherServicesAccount", { GCP_TF_APPLY_SA: APPLY.replace("app-", "other-") }],
    ["AnAccountOfAnotherKind", { GCP_TF_CHECK_SA: "owner@app-prod.iam.gserviceaccount.com" }],
    ["ControlCharacters", { GCP_TF_APPLY_SA: `x\u001b[8m${APPLY}` }],
    ["AnotherBucket", { GCP_TF_STATE_BUCKET: "evil-tfstate" }],
  ])("GivenTheOutputNames%s_WhenRun_ThenStopsAndGrantsNothing", async (_, change) => {
    const w = world({ output: { ...VARS, ...change } });
    expect(await w.go()).toBe(1);
    expect(w.text()).toContain("doesn't name app-prod's own");
    expect(w.text()).not.toContain("\u001b");
    expect(w.writes).toEqual([]);
  });

  it.each([
    ["no", { answers: ["n"] }, "nothing was set up"],
    ["Enter", { answers: [""] }, "nothing was set up"],
    ["no terminal", { interactive: false }, "needs a terminal"],
    ["a root without the output", { output: null }, "Add terraform_apply to the prod module"],
    [
      "Terraform's state unreadable",
      { output: null, outputError: "Error: storage: 403 for app-prod-tfstate" },
      "403 for app-prod-tfstate",
    ],
    [
      "a root whose identities are null",
      { output: { ...VARS, GCP_TF_APPLY_SA: null } },
      "Add terraform_apply to the prod module",
    ],
    [
      "main without the workflow",
      {
        git: { "git cat-file -e FETCH_HEAD:.github/workflows/terraform-apply.yml": { status: 1 } },
      },
      "main on GitHub has no .github/workflows/terraform-apply.yml",
    ],
    [
      "main without the lock file",
      { git: { "git cat-file -e FETCH_HEAD:infra/.terraform.lock.hcl": { status: 1 } } },
      "main on GitHub has no infra/.terraform.lock.hcl",
    ],
    [
      "a TF_VAR_ in the shell",
      { env: { TF_VAR_prod_budget_usd: "50" } },
      "Terraform also reads TF_VAR_prod_budget_usd",
    ],
    [
      "an auto.tfvars file",
      { git: { "git ls-files --cached": { stdout: "infra/local.auto.tfvars\n" } } },
      "Terraform also reads infra/local.auto.tfvars",
    ],
    ["infra/ unlike main's", { git: { "git diff": { status: 1 } } }, "differs from main"],
    [
      "a new infra/ file not on main",
      { git: { "git ls-files --others": { stdout: "infra/extra.tf\n" } } },
      "differs from main",
    ],
    [
      "main unreadable",
      { git: { "git fetch": { status: 128, stderr: "no route" } } },
      "couldn't read main from GitHub",
    ],
    ["tfvars without a repo", { tfvars: "" }, "has no github_repository"],
  ])("Given%s_WhenRun_ThenStopsWithTheReasonAndChangesNothing", async (_, opts, reason) => {
    const w = world(opts);
    expect(await w.go()).toBe(1);
    expect(w.text()).toContain(reason);
    expect(w.text()).not.toContain("still on");
    expect(w.writes).toEqual([]);
  });

  it("GivenGitHubDropsTheApprovalRule_WhenRun_ThenStopsBeforeTheSecretAndTheSwitch", async () => {
    const w = world({ storeReviewer: false });
    expect(await w.go()).toBe(1);
    expect(w.text()).toContain("apply-approval as main only with your approval");
    expect(w.secrets).toEqual({});
    expect(w.vars).toEqual({});
  });

  it("GivenABillingGrantFails_WhenRun_ThenTheSwitchStaysOff", async () => {
    const w = world({ grantFails: true });
    expect(await w.go()).toBe(1);
    expect(w.text()).toContain("sign in as the billing account's administrator");
    expect(w.vars).toEqual({});
  });

  it("GivenARepoWithNoInfraRoot_WhenRun_ThenAlreadyDone", async () => {
    const w = world();
    delete w.files[`${ROOT}/infra/main.tf`];
    expect(await w.go()).toBe(0);
    expect(w.calls).toEqual([]);
  });
});
