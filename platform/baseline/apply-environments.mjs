// The GitHub side of post-merge Terraform applies, shared by the control plane's `pnpm apply-env`
// (AI-1360, scripts/apply-environment.mjs) and the guided deploy of a managed project (AI-1376,
// deploy-github-apply.mjs): the two environments terraform-apply.yml runs in, the billing account
// roles its identities need, and the repo variables that turn it on. `api` is `ghApi`.
//
// AI-1483 (ADR-0734): the GitHub App's setup creates these two and `plan` and `plan-approval` from
// `environmentSettings`, and compares what it finds with `environmentDifference`
// (apps/api/src/github/terraform-environments.ts). Both are pure, so `pnpm plan-env` uses them too.
export const AUTO_ENV = "apply";
export const APPROVAL_ENV = "apply-approval";
export const PLAN_ENV = "plan";
/** Where a PR's plan run waits for Andy; `PLAN_APPROVAL_ENVIRONMENT` in packages/contracts. */
export const PLAN_APPROVAL_ENV = "plan-approval";

/** Open to branches by rule only; the one rule, `main`, is added after. */
const BY_RULE = { protected_branches: false, custom_branch_policies: true };

/**
 * The PUT body that creates one of the four environments. `reviewerId` approves the two approval
 * ones; Andy opens PRs himself, so a ban on self-review would leave him nobody to approve them.
 */
export function environmentSettings(env, reviewerId) {
  if (env === PLAN_ENV) return {};
  const person = [{ type: "User", id: reviewerId }];
  if (env === PLAN_APPROVAL_ENV)
    return {
      wait_timer: 0,
      reviewers: person,
      prevent_self_review: false,
      deployment_branch_policy: null,
    };
  return {
    reviewers: env === APPROVAL_ENV ? person : [],
    prevent_self_review: false,
    deployment_branch_policy: BY_RULE,
  };
}

/** The required reviewers GitHub answers for an environment. */
const requiredReviewers = (data) =>
  (data.protection_rules ?? []).flatMap((r) =>
    r.type === "required_reviewers" ? (r.reviewers ?? []) : [],
  );

/** What is wrong with an approval environment's reviewers, or null. */
function reviewerDifference(reviewers, reviewerId) {
  // An organization's repo has no one owner to compare with: any one person will do.
  const right =
    reviewers.length === 1 &&
    reviewers[0].type === "User" &&
    (reviewerId === null || reviewers[0].reviewer?.id === reviewerId);
  if (right) return null;
  return reviewerId === null
    ? "it doesn't have one person as its required reviewer"
    : "the repository's owner isn't its only required reviewer";
}

/** What is wrong with an environment's protection rules, or null. */
function ruleDifference(env, data, reviewerId) {
  const rules = data.protection_rules ?? [];
  const reviewers = requiredReviewers(data);
  if (env === PLAN_APPROVAL_ENV || env === APPROVAL_ENV) {
    const wrong = reviewerDifference(reviewers, reviewerId);
    if (wrong) return wrong;
  } else if (reviewers.length > 0) return "it also waits for a reviewer";
  if (rules.some((r) => r.prevent_self_review)) return "it doesn't allow self-review";
  if (rules.some((r) => r.type === "wait_timer")) return "it has a wait timer";
  // `plan`'s own rule, the secrets check, is a custom one: it is read apart.
  const known = ["required_reviewers", "branch_policy"];
  const other = env !== PLAN_ENV && rules.some((r) => !known.includes(r.type));
  return other ? "it has another protection rule" : null;
}

/** What is wrong with the branches an environment is open to, or null. */
function branchDifference(env, policy, branches) {
  if (env === PLAN_ENV || env === PLAN_APPROVAL_ENV)
    return policy ? "it is limited to some branches" : null;
  const mainOnly = policy?.custom_branch_policies === true && branches.join(",") === "main";
  return mainOnly ? null : "it isn't limited to main";
}

/**
 * How an existing environment differs from the rules it should have, or null. `found` is what
 * GitHub answered: `data` (the environment), `branches` (its branch rules' names), `secretsCheck`
 * (whether the App is its protection rule) and `secrets` (names). `reviewerId` null: any person.
 */
export function environmentDifference(env, found, reviewerId) {
  const { data, branches = [], secretsCheck = false, secrets = [] } = found;
  const wrong =
    ruleDifference(env, data, reviewerId) ??
    branchDifference(env, data.deployment_branch_policy, branches);
  if (wrong) return wrong;
  if (env === PLAN_ENV && !secretsCheck) return "it lacks the App's secrets check";
  if (env === PLAN_APPROVAL_ENV && secrets.length > 0) return "it holds secrets";
  return null;
}

/** Billing account roles, granted outside Terraform: only a billing administrator can. */
export const BILLING_GRANTS = [
  { account: "tf-check", role: "roles/billing.viewer" },
  { account: "tf-apply", role: "roles/billing.viewer" },
  { account: "tf-apply", role: "roles/billing.costsManager" },
];

/** A response's data, or a throw naming the call when its status isn't an expected one. */
export function must(res, what, ok = [200, 201, 204]) {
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
    must(
      api("PUT", envPath(repo, env), environmentSettings(env, reviewerId)),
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
      `${repo}: environment ${env}: main only${env === APPROVAL_ENV ? ", waits for your approval" : ""}`,
    );
  }
}

/** Whether the environment is main-only and, for approval, has the one reviewer. Throws when unreadable. */
export function environmentIsRight(api, repo, env, reviewerId) {
  const got = api("GET", envPath(repo, env));
  if (got.status === 404) return false;
  const data = must(got, `read environment ${env}`);
  // Without custom branch rules there is no list to read, and any branch may deploy.
  if (data.deployment_branch_policy?.custom_branch_policies !== true) return false;
  const branches = (
    must(api("GET", `${envPath(repo, env)}/deployment-branch-policies`), `read ${env} branches`)
      .branch_policies ?? []
  ).map((p) => p.name);
  const ids = requiredReviewers(data).map((x) => x.reviewer?.id);
  const wantIds = env === APPROVAL_ENV ? [reviewerId] : [];
  return branches.join(",") === "main" && ids.join(",") === wantIds.join(",");
}

/** Throws unless `environmentIsRight`. */
export function verifyEnvironment(api, repo, env, reviewerId) {
  if (!environmentIsRight(api, repo, env, reviewerId))
    throw new Error(
      `GitHub didn't store environment ${env} as main only${env === APPROVAL_ENV ? " with your approval" : ""}. Nothing was applied.`,
    );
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
