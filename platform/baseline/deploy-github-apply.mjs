// The last step of the guided deploy (AI-1376): turns on terraform-apply.yml (AI-1370, ADR-0670), so
// merged infra/ changes apply from GitHub and Andy never applies this project by hand again. It
// says what it will do and asks first, then works in this order, because GitHub creates a missing
// environment with no rules the moment a workflow names it: both environments, the tfvars secret in
// each, the billing account roles, both environments read back, and the variables that switch the
// workflow on last. The tfvars text goes only to `gh secret set` on stdin; it is never printed.
import path from "node:path";
import {
  APPROVAL_ENV,
  AUTO_ENV,
  BILLING_GRANTS,
  ensureEnvironments,
  environmentIsRight,
  must,
  setVariable,
  verifyEnvironment,
} from "./apply-environments.mjs";
import { isCloudRun } from "./deploy-cloud-run.mjs";
import { INFRA, stateBucket, TFVARS, tfvarsValues } from "./deploy-terraform.mjs";

/** The secret terraform-apply.yml reads infra/'s terraform.tfvars from. */
export const TFVARS_SECRET = "TFVARS_INFRA";
const WORKFLOW = ".github/workflows/terraform-apply.yml";
const LOCK = `${INFRA}/.terraform.lock.hcl`;
const RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/project-env.md";
/** The switch: the workflow does nothing until the last of these is set. */
const SWITCH = "GCP_TF_APPLY_SA";
const VARIABLES = ["GCP_TF_CHECK_SA", "GCP_TF_STATE_BUCKET", SWITCH];
const ENVIRONMENTS = [AUTO_ENV, APPROVAL_ENV];
const NO_IDENTITIES = `this project's Terraform doesn't make the identities GitHub applies with. Add terraform_apply to the prod module and the terraform_apply_variables output, as in "Applies from GitHub" (${RUNBOOK}), apply, then run deploy again.`;

const tail = (r) => (r.stderr || r.stdout).trim().split("\n").slice(-5).join("\n  ");
/** Terraform loads these by itself, but GitHub only gets terraform.tfvars. */
const AUTO_TFVARS = [`:(glob)${INFRA}/*.auto.tfvars`, `:(glob)${INFRA}/*.auto.tfvars.json`];
const tfvarsFile = (ctx) => path.join(ctx.root, INFRA, TFVARS);

/** The workflow's variables from the root's output, or why there are none to use. */
function applyVariables(ctx) {
  const r = ctx.run("terraform", [
    `-chdir=${INFRA}`,
    "output",
    "-json",
    "terraform_apply_variables",
  ]);
  if (r.status !== 0)
    return {
      problem: /Output "[^"]*" not found/.test(r.stderr)
        ? NO_IDENTITIES
        : `couldn't read Terraform's outputs:\n  ${tail(r)}`,
    };
  let vars;
  try {
    vars = JSON.parse(r.stdout);
  } catch {
    return { problem: "couldn't read Terraform's outputs: terraform printed something else." };
  }
  if (!VARIABLES.every((n) => typeof vars?.[n] === "string" && vars[n]))
    return { problem: NO_IDENTITIES };
  const problem = identityProblem(ctx, vars);
  return problem ? { problem } : { vars };
}

/**
 * Why those variables can't be used, or null. The output comes from the managed repo, and its
 * identities get roles on the whole billing account, so each must be this project's own.
 */
function identityProblem({ choices }, vars) {
  const project = choices.projectId;
  const service = (name, kind) => {
    const end = `-tf-${kind}@${project}.iam.gserviceaccount.com`;
    const id = vars[name].endsWith(end) ? vars[name].slice(0, -end.length) : "";
    return /^[a-z][a-z0-9-]*$/.test(id) ? id : null;
  };
  const checks = service("GCP_TF_CHECK_SA", "check");
  const own =
    project &&
    checks &&
    checks === service(SWITCH, "apply") &&
    vars.GCP_TF_STATE_BUCKET === stateBucket(project);
  return own
    ? null
    : `Terraform's terraform_apply_variables output doesn't name ${project}'s own <service>-tf-check and <service>-tf-apply accounts and state bucket, so no access was given. Check ${INFRA}/outputs.tf, then run deploy again.`;
}

/** The repo and billing account terraform.tfvars names: the ones Terraform just used. */
function targets(ctx) {
  const values = tfvarsValues(ctx.io.readFile(tfvarsFile(ctx)));
  const text = (key) => /^"([^"]+)"$/.exec(values.get(key) ?? "")?.[1] ?? "";
  const repo = text("github_repository");
  const billing = text("billing_account_id");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error(`${INFRA}/${TFVARS} has no github_repository`);
  if (!/^[0-9A-Z]{6}-[0-9A-Z]{6}-[0-9A-Z]{6}$/.test(billing))
    throw new Error(`${INFRA}/${TFVARS} has no billing_account_id`);
  return { repo, billing };
}

/** Each billing grant with the identity it goes to. */
const grants = (vars) =>
  BILLING_GRANTS.map(({ account, role }) => ({
    role,
    member: `serviceAccount:${account === "tf-check" ? vars.GCP_TF_CHECK_SA : vars.GCP_TF_APPLY_SA}`,
  }));

/** The billing account roles the identities still lack. Throws when gcloud can't read the policy. */
function missingGrants(ctx, billing, vars) {
  const r = ctx.run("gcloud", ["billing", "accounts", "get-iam-policy", billing, "--format=json"]);
  if (r.status !== 0)
    throw new Error(`can't read who has access to the billing account:\n  ${tail(r)}`);
  const bindings = JSON.parse(r.stdout).bindings ?? [];
  return grants(vars).filter(
    (g) =>
      !bindings.some((b) => b.role === g.role && !b.condition && b.members?.includes(g.member)),
  );
}

/** What is wrong with one environment's copy of terraform.tfvars, or null. */
function secretProblem(ctx, repo, env) {
  const r = ctx.io.api("GET", `repos/${repo}/environments/${env}/secrets/${TFVARS_SECRET}`);
  if (r.status === 404) return `secret ${TFVARS_SECRET} isn't in ${env}`;
  // GitHub keeps whole seconds. An older copy would make the next apply undo a local change.
  const edited = Math.floor(ctx.io.modifiedAt(tfvarsFile(ctx)) / 1000) * 1000;
  return Date.parse(must(r, `read secret ${TFVARS_SECRET}`).updated_at) >= edited
    ? null
    : `secret ${TFVARS_SECRET} in ${env} is older than your ${INFRA}/${TFVARS}`;
}

/** Everything still to set up, one line each. Throws when GitHub or gcloud can't be read. */
function remaining(ctx, vars) {
  const { repo, billing } = targets(ctx);
  const me = must(ctx.io.api("GET", "user"), "read your GitHub user");
  const problems = [];
  for (const env of ENVIRONMENTS) {
    if (ctx.io.api("GET", `repos/${repo}/environments/${env}`).status === 404) {
      problems.push(`environment ${env} is missing`);
      continue;
    }
    if (!environmentIsRight(ctx.io.api, repo, env, me.id))
      problems.push(
        `environment ${env} isn't main only${env === APPROVAL_ENV ? " with your approval" : ""}`,
      );
    const secret = secretProblem(ctx, repo, env);
    if (secret) problems.push(secret);
  }
  for (const g of missingGrants(ctx, billing, vars))
    problems.push(`${g.member} lacks ${g.role} on the billing account`);
  for (const name of VARIABLES) {
    const r = ctx.io.api("GET", `repos/${repo}/actions/variables/${name}`);
    if (r.status !== 200 || r.data?.value !== vars[name]) problems.push(`${name} isn't set`);
  }
  return problems;
}

/** Values the local plan used that GitHub wouldn't get, or null: its first apply would drop them. */
function strayInputs(ctx) {
  const files = ctx.run("git", ["ls-files", "--cached", "--others", "--", ...AUTO_TFVARS]);
  if (files.status !== 0) return `couldn't look for other tfvars files:\n  ${tail(files)}`;
  const names = [
    ...Object.keys(ctx.io.env).filter((n) => n.startsWith("TF_VAR_")),
    ...files.stdout.split("\n").filter(Boolean),
  ];
  return names.length
    ? `Terraform also reads ${names.join(", ")}, which GitHub won't have. Move those values into ${INFRA}/${TFVARS}, remove them there, then run deploy again.`
    : null;
}

/**
 * Why GitHub's `main` can't take over yet, or null: it must hold the workflow, the provider lock
 * file and the same infra/ that was just applied, or its first run would undo this deploy.
 */
function mainProblem(ctx) {
  const fetched = ctx.run("git", ["fetch", "--quiet", "origin", "main"]);
  if (fetched.status !== 0) return `couldn't read main from GitHub:\n  ${tail(fetched)}`;
  for (const file of [WORKFLOW, LOCK])
    if (ctx.run("git", ["cat-file", "-e", `FETCH_HEAD:${file}`]).status !== 0)
      return `main on GitHub has no ${file}; merge the platform update PR (or commit the file), pull main, then run deploy again.`;
  const same = ctx.run("git", ["diff", "--quiet", "FETCH_HEAD", "--", INFRA, `:(exclude)${LOCK}`]);
  const added = ctx.run("git", ["ls-files", "--others", "--exclude-standard", "--", INFRA]);
  if (same.status !== 0 || added.status !== 0 || added.stdout.trim())
    return `your ${INFRA}/ differs from main on GitHub, so its first apply would undo what you just applied. Merge your changes or pull main, then run deploy again.`;
  return null;
}

/**
 * Whether GitHub applies are on. Turns them off first when an environment lost its rules: plans
 * that should wait for Andy would apply by themselves. Called before anything that can stop the
 * step, and after a failure.
 */
function appliesAreOn(ctx, repo, me) {
  const { api, log } = ctx.io;
  const path = `repos/${repo}/actions/variables/${SWITCH}`;
  const on = api("GET", path);
  if (on.status === 404) return false;
  must(on, `read variable ${SWITCH}`);
  if (ENVIRONMENTS.every((env) => environmentIsRight(api, repo, env, me.id))) return true;
  must(api("DELETE", path), `delete ${SWITCH}, so GitHub can still apply without your approval`);
  log(
    `${repo}: an apply environment lost its rules, so GitHub could apply without your approval. Turned applies off (deleted ${SWITCH}) until this step sets them up again.`,
  );
  return false;
}

/** Sets everything up, the switch last. Throws at the first thing that fails. */
function setUp(ctx, vars, { repo, billing }, me) {
  const { io } = ctx;
  ensureEnvironments(io.api, repo, me.id, io);
  const text = io.readFile(tfvarsFile(ctx));
  for (const env of ENVIRONMENTS) {
    const r = ctx.run("gh", ["secret", "set", TFVARS_SECRET, "--repo", repo, "--env", env], {
      input: text,
    });
    if (r.status !== 0) throw new Error(`gh secret set ${TFVARS_SECRET} failed:\n  ${tail(r)}`);
    io.log(`${repo}: set ${env} secret ${TFVARS_SECRET}`);
  }
  for (const { member, role } of missingGrants(ctx, billing, vars)) {
    const r = ctx.run("gcloud", [
      "billing",
      "accounts",
      "add-iam-policy-binding",
      billing,
      "--quiet",
      `--member=${member}`,
      `--role=${role}`,
    ]);
    if (r.status !== 0)
      throw new Error(
        `gcloud couldn't grant ${role}; sign in as the billing account's administrator (gcloud auth login):\n  ${tail(r)}`,
      );
    io.log(`billing account: ${role} for ${member}`);
  }
  // Again, right before the switch: an apply in an environment with no rule would skip the approval.
  for (const env of ENVIRONMENTS) verifyEnvironment(io.api, repo, env, me.id);
  for (const name of VARIABLES) setVariable(io.api, repo, name, vars[name], io);
}

const turnOff = (repo) => `To turn them off: gh variable delete ${SWITCH} --repo ${repo}`;

/** Asks, then sets everything up. Why it stopped, or undefined. */
async function askAndSetUp(ctx, to, me) {
  const { io } = ctx;
  const { vars, problem } = applyVariables(ctx);
  const notReady = problem ?? strayInputs(ctx) ?? mainProblem(ctx);
  if (notReady) return notReady;
  if (!io.interactive) return "needs a terminal to ask you first; run deploy in one.";
  io.log(
    [
      `\nThis lets GitHub apply ${INFRA}/ for ${to.repo} after each merge to main. It sets:`,
      `- environments ${AUTO_ENV} (main only) and ${APPROVAL_ENV} (main only, waits for ${me.login})`,
      `- secret ${TFVARS_SECRET} in both, from your ${INFRA}/${TFVARS} (never shown)`,
      ...grants(vars).map((g) => `- ${g.role} on the billing account for ${g.member}`),
      `- variables ${VARIABLES.join(", ")}, last: they turn it on`,
    ].join("\n"),
  );
  if (!/^y(es)?$/i.test((await io.ask("Go ahead? [y/N] ")).trim()))
    return "you said no, so nothing was set up. Every other step is done; run deploy again to set it up.";
  try {
    setUp(ctx, vars, to, me);
  } catch (e) {
    return e.message;
  }
}

/** Turns on Terraform applies from GitHub for a cloud-run project, after asking. */
export const GITHUB_APPLY_STEP = {
  id: "github-apply",
  title: "Apply later Terraform changes from GitHub",
  check(ctx) {
    if (!isCloudRun(ctx.io, ctx.root)) return true;
    const { vars, problem } = applyVariables(ctx);
    if (problem) return problem;
    try {
      const problems = remaining(ctx, vars);
      return problems.length === 0 || problems.join("; ");
    } catch (e) {
      return e.message;
    }
  },
  async action(ctx) {
    const { io } = ctx;
    let to;
    try {
      to = targets(ctx);
      const me = must(io.api("GET", "user"), "read your GitHub user");
      appliesAreOn(ctx, to.repo, me);
      const stopped = await askAndSetUp(ctx, to, me);
      if (!stopped) {
        io.log(`Runs show at https://github.com/${to.repo}/actions/workflows/terraform-apply.yml`);
        return;
      }
      return appliesAreOn(ctx, to.repo, me)
        ? `${stopped}\n  GitHub applies are still on for ${to.repo}, with the setup from an earlier run: the next merge that changes ${INFRA}/ applies with it. ${turnOff(to.repo)}`
        : stopped;
    } catch (e) {
      // GitHub couldn't be read or changed, so whether applies are on, and still wait for Andy, is unknown.
      return to
        ? `${e.message}\n  If an earlier run turned on GitHub applies for ${to.repo}, they are still on, perhaps without your approval. ${turnOff(to.repo)}`
        : e.message;
    }
  },
};
