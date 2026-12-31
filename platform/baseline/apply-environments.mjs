// The GitHub side of post-merge Terraform applies, shared by the control plane's `pnpm apply-env`
// (AI-1360, scripts/apply-environment.mjs) and the guided deploy of a managed project (AI-1376,
// deploy-github-apply.mjs): the two environments terraform-apply.yml runs in, the billing account
// roles its identities need, and the repo variables that turn it on. `api` is `ghApi`.
export const AUTO_ENV = "apply";
export const APPROVAL_ENV = "apply-approval";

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
  const ids = (data.protection_rules ?? [])
    .filter((r) => r.type === "required_reviewers")
    .flatMap((r) => (r.reviewers ?? []).map((x) => x.reviewer?.id));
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
