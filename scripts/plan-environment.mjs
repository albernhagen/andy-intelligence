// AI-1280 (ADR-0622): this repo's `plan` environment in one command, for Andy's Mac, instead of
// runbook steps by hand. CI's Terraform plan names `plan`; this creates it, copies the plan's
// variable secrets into it from infra/control-plane/terraform.tfvars, enables the App's secrets
// check on it, deletes the repo-level copies once the workflow on main names the environment,
// and applies infra/bootstrap (which binds the plan identity to the environment). Managed repos
// have no CI plan identity, so this is for this repo only. Safe to run again: it does only what
// is missing.
//
// First it creates `plan-approval` (AI-1451, ADR-0720): a PR's plan run waits there for Andy, its
// only reviewer, and it holds no secrets.
//
//   pnpm plan-env [owner/repo] [--no-apply]
//
// Secret values go only to `gh secret set`; they are never printed.
/* global console */
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { must } from "../platform/baseline/apply-environments.mjs";
import { ghApi } from "../platform/baseline/baseline.mjs";
import { realIo } from "../platform/baseline/onboard.mjs";
import { DEFAULT_REPO, ensureAppRule } from "./claude-token.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV = "plan";
/** Where a PR's plan run waits for Andy; `PLAN_APPROVAL_ENVIRONMENT` in packages/domain. */
const APPROVAL_ENV = "plan-approval";
const WORKFLOW = ".github/workflows/terraform-plan.yml";

/** The plan's secrets: name, its terraform.tfvars key, and whether the plan fails without it. */
export const PLAN_SECRETS = [
  { name: "TF_VAR_ALLOWED_EMAILS", key: "allowed_emails", required: true },
  { name: "TF_VAR_ALERT_EMAIL", key: "alert_email", required: true },
  { name: "TF_VAR_EMAIL_ENABLED", key: "email_enabled", required: false },
  { name: "TF_VAR_EMAIL_FROM", key: "email_from", required: false },
  { name: "TF_VAR_EMAIL_TO", key: "email_to", required: false },
];
/** Repo secrets no job may read with no environment (R-AI-1280): deleted when safe. */
const API_KEY = "ANTHROPIC_API_KEY";
const RETIRED = ["AGENT_EVALS_ANTHROPIC_API_KEY"];

const USAGE = `Usage: pnpm plan-env [owner/repo] [--no-apply]
Sets up the plan environments for ${DEFAULT_REPO} (default): plan-approval, where a PR's plan
waits for your approval, and plan, with the TF_VAR_* secrets from
infra/control-plane/terraform.tfvars and the App's secrets check. Then it deletes the repo-level
copies and runs terraform apply in infra/bootstrap (it asks before changing anything).
Needs gh, signed in as the repository's owner.
  --no-apply   skip the infra/bootstrap apply`;

export function parseArgs(argv) {
  const o = { repo: DEFAULT_REPO, apply: true, help: false };
  for (const a of argv) {
    if (a === "--no-apply") o.apply = false;
    else if (a === "-h" || a === "--help") o.help = true;
    else if (/^[\w.-]+\/[\w.-]+$/.test(a)) o.repo = a;
    else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  return o;
}

/**
 * Single-line `key = value` entries of a tfvars file, as a TF_VAR_ value: a quoted string loses its
 * quotes, anything else (a list, a bool) stays as written. Multi-line values are skipped.
 */
export function tfvarsValues(text) {
  const out = {};
  let depth = 0; // inside a multi-line value: its lines aren't top-level entries
  for (const line of text.split("\n")) {
    const code = line.replace(/#.*$/, "");
    const before = depth;
    depth += (code.match(/[[{]/g) ?? []).length - (code.match(/[\]}]/g) ?? []).length;
    if (before > 0) continue;
    const m = /^([a-z_][a-z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line);
    if (!m || depth > 0) continue;
    const v = m[2].replace(/\s+#.*$/, "");
    out[m[1]] = /^"[^"]*"$/.test(v) ? v.slice(1, -1) : v;
  }
  return out;
}

function presence(res, what) {
  if (res.status === 200) return "present";
  if (res.status === 404) return "absent";
  throw new Error(`read ${what}: HTTP ${res.status}`);
}

const envBase = (repo) => `repos/${repo}/environments/${ENV}`;

/** Whether the default branch's terraform-plan.yml names the `plan` environment. */
export function workflowNamesPlan(api, repo) {
  const info = api("GET", `repos/${repo}`);
  if (info.status !== 200) throw new Error(`read ${repo}: HTTP ${info.status}`);
  const ref = encodeURIComponent(info.data.default_branch);
  const file = api("GET", `repos/${repo}/contents/${WORKFLOW}?ref=${ref}`);
  if (file.status === 404) return false;
  if (file.status !== 200) throw new Error(`read ${WORKFLOW}: HTTP ${file.status}`);
  const text = Buffer.from(file.data.content ?? "", "base64").toString("utf8");
  return /^ {4}environment: plan\s*$/m.test(text);
}

/** Creates `plan` with no branch restriction (PRs plan) when missing. */
function ensureEnvironment(api, repo, io) {
  if (presence(api("GET", envBase(repo)), `environment ${ENV}`) === "present") return;
  const put = api("PUT", envBase(repo), {});
  if (put.status !== 200) throw new Error(`create environment ${ENV}: HTTP ${put.status}`);
  io.log(`${repo}: created environment ${ENV}`);
}

/** What keeps `plan-approval` from being "only this person approves, no secrets"; null when it is. */
function approvalEnvironmentMiss(api, repo, reviewerId) {
  const base = `repos/${repo}/environments/${APPROVAL_ENV}`;
  const got = api("GET", base);
  if (got.status === 404) return "it doesn't exist";
  const env = must(got, `read environment ${APPROVAL_ENV}`);
  const rules = env.protection_rules ?? [];
  const reviewers = rules.flatMap((r) => r.reviewers ?? []);
  if (
    reviewers.length !== 1 ||
    reviewers[0].type !== "User" ||
    reviewers[0].reviewer?.id !== reviewerId
  )
    return "you aren't its only required reviewer";
  // Andy opens PRs himself: a self-review ban would leave him nobody to approve them.
  if (rules.some((r) => r.type !== "required_reviewers" || r.prevent_self_review))
    return "it has another protection rule";
  if (env.deployment_branch_policy) return "it is limited to some branches";
  const secrets = must(api("GET", `${base}/secrets`), `read ${APPROVAL_ENV} secrets`);
  return secrets.total_count === 0 ? null : "it holds secrets";
}

/**
 * AI-1451: `plan-approval`, with the signed-in repository owner as its only reviewer (the secrets
 * check counts nobody else's approval) and no secrets. Reads it back; throws on anything else.
 */
function ensureApprovalEnvironment(api, repo, io) {
  const me = must(api("GET", "user"), "read your GitHub user");
  const owner = repo.split("/")[0];
  if (me.login.toLowerCase() !== owner.toLowerCase())
    throw new Error(`gh is signed in as ${me.login}: sign in as ${owner}, who approves the plans`);
  if (approvalEnvironmentMiss(api, repo, me.id) === null) return;
  const settings = {
    wait_timer: 0,
    reviewers: [{ type: "User", id: me.id }],
    prevent_self_review: false,
    deployment_branch_policy: null,
  };
  must(
    api("PUT", `repos/${repo}/environments/${APPROVAL_ENV}`, settings),
    `set environment ${APPROVAL_ENV}`,
  );
  const miss = approvalEnvironmentMiss(api, repo, me.id);
  if (miss)
    throw new Error(
      `GitHub's environment ${APPROVAL_ENV} isn't right: ${miss}. Fix it in Settings → Environments, then run this again`,
    );
  io.log(`${repo}: a PR's Terraform plan now waits in ${APPROVAL_ENV} for ${me.login}`);
}

/** Copies each plan secret the environment lacks; returns the names still missing. */
function copySecrets(api, repo, io, values) {
  const missing = [];
  for (const s of PLAN_SECRETS) {
    const had = presence(api("GET", `${envBase(repo)}/secrets/${s.name}`), `${ENV} ${s.name}`);
    if (had === "present") continue;
    const value = io.env[s.name]?.trim() || values[s.key];
    if (!value) {
      if (s.required) missing.push(s.name);
      continue;
    }
    io.setSecret(repo, s.name, value, ENV);
    io.log(`${repo}: set ${ENV} secret ${s.name}`);
  }
  return missing;
}

/** Deletes a repo secret when present; true when it was there. */
function deleteRepoSecret(api, repo, io, name, why) {
  const path = `repos/${repo}/actions/secrets/${name}`;
  if (presence(api("GET", path), `repo secret ${name}`) === "absent") return false;
  const del = api("DELETE", path);
  if (del.status !== 204 && del.status !== 404)
    throw new Error(`delete repo secret ${name}: HTTP ${del.status}`);
  io.log(`${repo}: deleted the repo secret ${name} (${why})`);
  return true;
}

/** The API key: kept only in `agent` (R-AI-1280); moved there from $ANTHROPIC_API_KEY if needed. */
function settleApiKey(api, repo, io) {
  const repoPath = `repos/${repo}/actions/secrets/${API_KEY}`;
  if (presence(api("GET", repoPath), `repo secret ${API_KEY}`) === "absent") return true;
  const inAgent = presence(
    api("GET", `repos/${repo}/environments/agent/secrets/${API_KEY}`),
    `agent ${API_KEY}`,
  );
  if (inAgent === "absent") {
    const value = io.env[API_KEY]?.trim();
    if (!value) {
      io.log(
        `${repo}: kept the repo secret ${API_KEY}: set $${API_KEY} to copy it into agent first, or delete it if you don't use pay-per-use`,
      );
      return false;
    }
    io.setSecret(repo, API_KEY, value, "agent");
    io.log(`${repo}: set agent secret ${API_KEY}`);
  }
  deleteRepoSecret(api, repo, io, API_KEY, "agent holds it");
  return true;
}

/**
 * Every GitHub step. `code` 0 when done, 1 when something is left (said why); `planReady` when the
 * environment is complete and main's workflow names it, so infra/bootstrap may be applied.
 */
export function setUp({ api, io, repo, values }) {
  ensureApprovalEnvironment(api, repo, io);
  ensureEnvironment(api, repo, io);
  const missing = copySecrets(api, repo, io, values);
  ensureAppRule(api, repo, ENV, io);
  let left = 0;
  let planReady = false;
  if (missing.length) {
    io.log(
      `${repo}: ${ENV} still lacks ${missing.join(", ")}: add them to infra/control-plane/terraform.tfvars (or export them) and run again`,
    );
    left = 1;
  } else if (!workflowNamesPlan(api, repo)) {
    io.log(
      `${repo}: kept the repo TF_VAR_* secrets: ${WORKFLOW} on the default branch doesn't name ${ENV} yet (merge AI-1280 first)`,
    );
    left = 1;
  } else {
    for (const s of PLAN_SECRETS) deleteRepoSecret(api, repo, io, s.name, `${ENV} holds it`);
    planReady = true;
  }
  for (const name of RETIRED) deleteRepoSecret(api, repo, io, name, "retired (AI-945)");
  if (!settleApiKey(api, repo, io)) left = 1;
  return { code: left, planReady };
}

/** `terraform apply` in infra/bootstrap; terraform itself shows the plan and asks. */
function applyBootstrap(io) {
  io.log("infra/bootstrap: terraform apply (binds the plan identity to the plan environment)");
  // $TERRAFORM picks another binary (tfenv, say); Andy's Mac has terraform on PATH (m0-setup.md).
  const bin = io.env.TERRAFORM || "terraform";
  const r = spawnSync(bin, ["-chdir=" + join(ROOT, "infra/bootstrap"), "apply"], {
    stdio: "inherit",
  });
  if (r.error) throw new Error(`terraform: ${r.error.message}; is it installed and on PATH?`);
  return r.status === 0 ? 0 : 1;
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  const io = realIo();
  const tfvars = join(ROOT, "infra/control-plane/terraform.tfvars");
  const values = existsSync(tfvars) ? tfvarsValues(readFileSync(tfvars, "utf8")) : {};
  const { code, planReady } = setUp({ api: ghApi, io, repo: o.repo, values });
  // Only once the workflow names the environment: applied first, CI plans would fail until then.
  if (!o.apply || !planReady || o.repo !== DEFAULT_REPO) return code;
  return Math.max(code, applyBootstrap(io));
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
