// AI-1360 (ADR-0658): the last Terraform apply from Andy's Mac. Sets up this repo so
// terraform-apply.yml applies infra/control-plane and infra/billing from main from now on: a plan
// that only adds or updates applies by itself; one that destroys, replaces or changes access waits
// for Andy's approval. Shows what it will do and asks first; terraform asks again before the
// bootstrap apply. Safe to run again: it does only what is missing, and refreshes the settings.
//
//   pnpm apply-env [owner/repo]
//
// 1. Environments `apply` (main only, no reviewer) and `apply-approval` (main only, Andy approves).
// 2. Secrets TFVARS_CONTROL_PLANE and TFVARS_BILLING in both, from each root's terraform.tfvars.
// 3. terraform apply in infra/bootstrap (creates tf-check and tf-apply, binds them to the workflow).
// 4. Billing account grants with gcloud: Billing Account Viewer for both, Costs Manager for tf-apply.
// 5. Repo variables GCP_TF_CHECK_SA and GCP_TF_APPLY_SA, last: the workflow runs once they exist.
// 6. Optionally runs Terraform apply in GitHub, which applies whatever main holds now.
//
// Secret values go only to `gh secret set`; they are never printed.
/* global console */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ghApi } from "../platform/baseline/baseline.mjs";
import { realIo } from "../platform/baseline/onboard.mjs";
import { DEFAULT_REPO } from "./claude-token.mjs";
import { tfvarsValues } from "./plan-environment.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const AUTO_ENV = "apply";
export const APPROVAL_ENV = "apply-approval";
const WORKFLOW = "terraform-apply.yml";

/** The roots CI applies and the secret holding each one's terraform.tfvars text. */
export const APPLY_ROOTS = [
  { root: "infra/control-plane", secret: "TFVARS_CONTROL_PLANE" },
  { root: "infra/billing", secret: "TFVARS_BILLING" },
];

/** Billing account roles, granted outside Terraform: only a billing administrator can. */
export const BILLING_GRANTS = [
  { account: "tf-check", role: "roles/billing.viewer" },
  { account: "tf-apply", role: "roles/billing.viewer" },
  { account: "tf-apply", role: "roles/billing.costsManager" },
];

const USAGE = `Usage: pnpm apply-env [owner/repo]
Lets GitHub Actions apply infra/control-plane and infra/billing from main (${DEFAULT_REPO} by
default). Shows what it will do and asks first. Needs gh (signed in as the person who approves),
terraform and gcloud (signed in as the billing account's administrator).`;

export function parseArgs(argv) {
  const o = { repo: DEFAULT_REPO, help: false };
  for (const a of argv) {
    if (a === "-h" || a === "--help") o.help = true;
    else if (/^[\w.-]+\/[\w.-]+$/.test(a)) o.repo = a;
    else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  return o;
}

function must(res, what, ok = [200, 201, 204]) {
  if (!ok.includes(res.status)) throw new Error(`${what}: HTTP ${res.status}`);
  return res.data;
}

const envPath = (repo, env) => `repos/${repo}/environments/${env}`;

/**
 * Both environments, each open to `main` only; `apply-approval` also needs `reviewerId`'s
 * approval. Reads them back and throws unless GitHub stored exactly that.
 */
export function ensureEnvironments(api, repo, reviewerId, io) {
  for (const env of [AUTO_ENV, APPROVAL_ENV]) {
    const reviewers = env === APPROVAL_ENV ? [{ type: "User", id: reviewerId }] : [];
    must(
      api("PUT", envPath(repo, env), {
        reviewers,
        prevent_self_review: false,
        deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      }),
      `set environment ${env}`,
    );
    const policies = `${envPath(repo, env)}/deployment-branch-policies`;
    const names = (must(api("GET", policies), `read ${env} branches`).branch_policies ?? []).map(
      (p) => p.name,
    );
    if (!names.includes("main"))
      must(api("POST", policies, { name: "main", type: "branch" }), `limit ${env} to main`);
    for (const p of must(api("GET", policies), `read ${env} branches`).branch_policies ?? []) {
      if (p.name !== "main")
        must(api("DELETE", `${policies}/${p.id}`), `remove ${env} branch ${p.name}`);
    }
    verifyEnvironment(api, repo, env, reviewerId);
    io.log(
      `${repo}: environment ${env}: main only${reviewers.length ? ", waits for your approval" : ""}`,
    );
  }
}

/** Throws unless the environment is main-only and, for approval, has the one reviewer. */
export function verifyEnvironment(api, repo, env, reviewerId) {
  const data = must(api("GET", envPath(repo, env)), `read environment ${env}`);
  const branches = (
    must(api("GET", `${envPath(repo, env)}/deployment-branch-policies`), `read ${env} branches`)
      .branch_policies ?? []
  ).map((p) => p.name);
  const custom = data.deployment_branch_policy?.custom_branch_policies === true;
  const ids = (data.protection_rules ?? [])
    .filter((r) => r.type === "required_reviewers")
    .flatMap((r) => (r.reviewers ?? []).map((x) => x.reviewer?.id));
  const wantIds = env === APPROVAL_ENV ? [reviewerId] : [];
  if (!custom || branches.join(",") !== "main" || ids.join(",") !== wantIds.join(","))
    throw new Error(
      `GitHub didn't store environment ${env} as main only${wantIds.length ? " with your approval" : ""}. Nothing was applied.`,
    );
}

/** The roots' terraform.tfvars text; throws naming any root that has none or example values. */
export function readTfvars(read) {
  const out = {};
  for (const { root, secret } of APPLY_ROOTS) {
    const text = read(join(root, "terraform.tfvars"));
    if (!text)
      throw new Error(
        `${root}/terraform.tfvars is missing: copy terraform.tfvars.example there and fill it in`,
      );
    const values = tfvarsValues(text);
    const example = Object.entries(values).find(([, v]) =>
      /XXXXXX|you@example\.com|example-/.test(v),
    );
    if (example)
      throw new Error(`${root}/terraform.tfvars still has the example value of ${example[0]}`);
    out[secret] = text;
  }
  return out;
}

/** Sets both environments' TFVARS_* secrets to the local files' text. */
export function setSecrets(io, repo, texts) {
  for (const env of [AUTO_ENV, APPROVAL_ENV]) {
    for (const [name, value] of Object.entries(texts)) {
      io.setSecret(repo, name, value, env);
      io.log(`${repo}: set ${env} secret ${name}`);
    }
  }
}

/** Sets a repo variable (create or update). */
export function setVariable(api, repo, name, value, io) {
  const path = `repos/${repo}/actions/variables`;
  const got = api("GET", `${path}/${name}`);
  if (got.status === 200 && got.data?.value === value) return;
  if (got.status === 200) must(api("PATCH", `${path}/${name}`, { name, value }), `set ${name}`);
  else if (got.status === 404) must(api("POST", path, { name, value }), `set ${name}`);
  else throw new Error(`read variable ${name}: HTTP ${got.status}`);
  io.log(`${repo}: set variable ${name}`);
}

/** The billing account ID from infra/billing/terraform.tfvars. */
export function billingAccount(text) {
  const id = tfvarsValues(text).billing_account_id;
  if (!/^[0-9A-Z]{6}-[0-9A-Z]{6}-[0-9A-Z]{6}$/.test(id ?? ""))
    throw new Error("infra/billing/terraform.tfvars has no billing_account_id");
  return id;
}

function sh(io, bin, args, opts = {}) {
  const r = spawnSync(bin, args, { encoding: "utf8", ...opts });
  if (r.error) throw new Error(`${bin}: ${r.error.message}; is it installed and on PATH?`);
  return r;
}

/** Every step, in order. `steps` holds the parts that touch the Mac's tools (tests fake them). */
export async function run({ api, io, repo, read, steps }) {
  const me = must(api("GET", "user"), "read your GitHub user");
  const texts = readTfvars(read);
  const billing = billingAccount(texts.TFVARS_BILLING);
  io.log(
    [
      `This lets GitHub Actions apply infra/control-plane and infra/billing for ${repo} from main.`,
      `- environments ${AUTO_ENV} (main only) and ${APPROVAL_ENV} (main only, waits for ${me.login})`,
      `- secrets ${Object.keys(texts).join(", ")} in both, from your terraform.tfvars files`,
      "- terraform apply in infra/bootstrap (shows the plan and asks again)",
      "- billing account grants for tf-check and tf-apply (gcloud)",
      "- repo variables GCP_TF_CHECK_SA and GCP_TF_APPLY_SA, which turn the workflow on",
    ].join("\n"),
  );
  if (!/^y(es)?$/i.test((await io.ask("Go ahead? [y/N] ")).trim())) {
    io.log("Nothing changed.");
    return 1;
  }
  ensureEnvironments(api, repo, me.id, io);
  setSecrets(io, repo, texts);
  if (!steps.applyBootstrap()) {
    io.log("infra/bootstrap wasn't applied, so GitHub can't apply yet. Run this again.");
    return 1;
  }
  const outputs = steps.bootstrapOutputs();
  const emails = {
    "tf-check": outputs.tf_check_service_account,
    "tf-apply": outputs.tf_apply_service_account,
  };
  for (const g of BILLING_GRANTS) {
    steps.grantBilling(billing, emails[g.account], g.role);
    io.log(`billing account: ${g.role} for ${g.account}`);
  }
  // The environments again, last thing before the switch: an environment GitHub makes on its own
  // has no rule, and an apply in it would skip the approval.
  for (const env of [AUTO_ENV, APPROVAL_ENV]) verifyEnvironment(api, repo, env, me.id);
  setVariable(api, repo, "GCP_TF_CHECK_SA", emails["tf-check"], io);
  setVariable(api, repo, "GCP_TF_APPLY_SA", emails["tf-apply"], io);
  io.log(
    `Done. From now on, merges to main that change those roots apply in Actions → ${WORKFLOW}.`,
  );
  if (
    /^y(es)?$/i.test(
      (await io.ask("Run Terraform apply in GitHub now, for what main holds? [y/N] ")).trim(),
    )
  ) {
    steps.dispatch(repo);
    io.log(`Started. Watch it at https://github.com/${repo}/actions/workflows/${WORKFLOW}`);
  }
  return 0;
}

function realSteps(io) {
  const terraform = io.env.TERRAFORM || "terraform";
  const bootstrap = join(ROOT, "infra/bootstrap");
  return {
    applyBootstrap: () =>
      sh(io, terraform, [`-chdir=${bootstrap}`, "apply"], { stdio: "inherit" }).status === 0,
    bootstrapOutputs: () => {
      const r = sh(io, terraform, [`-chdir=${bootstrap}`, "output", "-json"]);
      if (r.status !== 0) throw new Error("terraform output failed in infra/bootstrap");
      const o = JSON.parse(r.stdout);
      return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.value]));
    },
    grantBilling: (account, email, role) => {
      if (!email) throw new Error("infra/bootstrap has no tf-check/tf-apply outputs yet");
      const r = sh(io, "gcloud", [
        "billing",
        "accounts",
        "add-iam-policy-binding",
        account,
        "--quiet",
        `--member=serviceAccount:${email}`,
        `--role=${role}`,
      ]);
      if (r.status !== 0)
        throw new Error(
          `gcloud couldn't grant ${role}; sign in as the billing account's administrator (gcloud auth login)`,
        );
    },
    dispatch: (repo) => {
      const r = sh(io, "gh", ["workflow", "run", WORKFLOW, "--repo", repo, "--ref", "main"]);
      if (r.status !== 0) throw new Error(`gh workflow run ${WORKFLOW} failed: ${r.stderr}`);
    },
  };
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  const io = realIo();
  const read = (p) => {
    const f = join(ROOT, p);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  };
  return run({ api: ghApi, io, repo: o.repo, read, steps: realSteps(io) });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e.message);
      process.exitCode = 2;
    },
  );
}
