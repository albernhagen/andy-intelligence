import { z } from "zod";
import {
  AGENT_TOKEN_ENVIRONMENT,
  PREVIEW_DEPLOY_ENVIRONMENT,
  PREVIEW_TOKEN_ENVIRONMENT,
  REVIEW_TOKEN_ENVIRONMENT,
} from "./agent-token";
import {
  APPLY_APPROVAL_ENVIRONMENT,
  APPLY_ENVIRONMENT,
  PLAN_APPROVAL_ENVIRONMENT,
  PLAN_ENVIRONMENT,
  TERRAFORM_ENVIRONMENTS,
} from "./code-host";

/**
 * What the App's installation on a repo has accepted (AI-563): whether it may write workflow
 * files, and the page where the installation's owner reviews and accepts the App's permissions.
 * A permission the App asks for but the owner hasn't accepted yet reads as not granted.
 */
export const AppAccess = z.object({
  workflows: z.boolean(),
  acceptUrl: z
    .string()
    .url()
    .refine((u) => u.startsWith("https://"), { message: "an https URL" }),
});
export type AppAccess = z.infer<typeof AppAccess>;

/** What a settings read returned: the host's status and its parsed body (AI-113). */
export const RepoSettingRead = z.object({
  status: z.number().int(),
  data: z.unknown(),
});
export type RepoSettingRead = z.infer<typeof RepoSettingRead>;

/**
 * A settings read's path under the repo: plain segments and an optional query, never `..`, a
 * leading `/`, `#` or a scheme, so the read can't leave the repo. Throws otherwise.
 */
export function assertSettingSubpath(subpath: string): void {
  const [path = "", query] = subpath.split("?", 2);
  const pathOk = path === "" || /^[A-Za-z0-9._%-]+(\/[A-Za-z0-9._%-]+)*$/.test(path);
  const segmentsOk = path.split("/").every((seg) => !/^(\.|%2e)+$/i.test(seg));
  const queryOk = query === undefined || /^[A-Za-z0-9_=&-]*$/.test(query);
  if (!pathOk || !segmentsOk || !queryOk || /%2f/i.test(path)) {
    throw new Error(`unsafe settings path: ${JSON.stringify(subpath)}`);
  }
}

/** A settings write's method (AI-429): never a repo or ruleset delete. */
export type RepoSettingMethod = "PUT" | "PATCH" | "POST" | "DELETE";

/**
 * The settings writes the platform files sections make (AI-429, ADR-0173), and nothing else: the repo
 * itself (PATCH), the security toggles (PUT/DELETE), code scanning default setup (PATCH), Actions
 * permissions (PUT), labels (POST, PATCH one), rulesets (POST, PUT one by id), the `agent`
 * environment with its branch rule (AI-564), and the Terraform environments (AI-1483).
 */
const SETTING_WRITES: [RegExp, RepoSettingMethod[]][] = [
  [/^$/, ["PATCH"]],
  [
    /^(vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting)$/,
    ["PUT", "DELETE"],
  ],
  [/^code-scanning\/default-setup$/, ["PATCH"]],
  [/^actions\/permissions(\/workflow)?$/, ["PUT"]],
  [/^labels$/, ["POST"]],
  [/^labels\/[A-Za-z0-9._%-]+$/, ["PATCH"]],
  [/^rulesets$/, ["POST"]],
  [/^rulesets\/[0-9]{1,12}$/, ["PUT"]],
  // AI-564 (ADR-0216): the `agent` environment, deployment branches by rule only, and its rule.
  [new RegExp(`^environments/${AGENT_TOKEN_ENVIRONMENT}$`), ["PUT"]],
  [new RegExp(`^environments/${AGENT_TOKEN_ENVIRONMENT}/deployment-branch-policies$`), ["POST"]],
  // AI-1268 (ADR-0608): the `review` environment, created with no branch rule.
  [new RegExp(`^environments/${REVIEW_TOKEN_ENVIRONMENT}$`), ["PUT"]],
  // AI-1299 (ADR-0636): the `preview` environment, created empty (no secrets, no branch rule).
  [new RegExp(`^environments/${PREVIEW_DEPLOY_ENVIRONMENT}$`), ["PUT"]],
  // AI-1273 (ADR-0596): the App's secrets check as the gated environments' protection rule;
  // AI-1311 adds `preview-check`, which is only ruled, never created or changed.
  [
    new RegExp(
      `^environments/(${AGENT_TOKEN_ENVIRONMENT}|${REVIEW_TOKEN_ENVIRONMENT}|${PREVIEW_DEPLOY_ENVIRONMENT}|${PREVIEW_TOKEN_ENVIRONMENT}|${PLAN_ENVIRONMENT})/deployment_protection_rules$`,
    ),
    ["POST"],
  ],
  // AI-1483 (ADR-0734): the Terraform environments, each with its one fixed set of rules.
  [new RegExp(`^environments/(${TERRAFORM_ENVIRONMENTS.join("|")})$`), ["PUT"]],
  [
    new RegExp(
      `^environments/(${APPLY_ENVIRONMENT}|${APPLY_APPROVAL_ENVIRONMENT})/deployment-branch-policies$`,
    ),
    ["POST"],
  ],
];

/**
 * AI-1483 (ADR-0734): a Terraform environment's PUT is exactly its rules. An approval environment
 * always names one person as its reviewer, so a bug can't create it open; both apply ones are
 * limited by branch rules.
 */
const oneReviewer = z.tuple([
  z.strictObject({ type: z.literal("User"), id: z.number().int().positive() }),
]);
const branchRulesOnly = z.strictObject({
  protected_branches: z.literal(false),
  custom_branch_policies: z.literal(true),
});
const TERRAFORM_BODIES: Record<string, z.ZodType> = {
  [PLAN_ENVIRONMENT]: z.strictObject({}),
  [PLAN_APPROVAL_ENVIRONMENT]: z.strictObject({
    wait_timer: z.literal(0),
    reviewers: oneReviewer,
    prevent_self_review: z.literal(false),
    deployment_branch_policy: z.null(),
  }),
  [APPLY_ENVIRONMENT]: z.strictObject({
    reviewers: z.tuple([]),
    prevent_self_review: z.literal(false),
    deployment_branch_policy: branchRulesOnly,
  }),
  [APPLY_APPROVAL_ENVIRONMENT]: z.strictObject({
    reviewers: oneReviewer,
    prevent_self_review: z.literal(false),
    deployment_branch_policy: branchRulesOnly,
  }),
};

/** Fields an environment PUT may carry: the branch rule, and protections kept as they were. */
const ENVIRONMENT_FIELDS = new Set([
  "deployment_branch_policy",
  "wait_timer",
  "reviewers",
  "prevent_self_review",
  "can_admins_bypass",
]);

/**
 * The `agent` environment's writes (AI-564): the PUT must restrict deployment branches to custom
 * rules (never every branch, never no rule); its one branch rule is `main`, no pattern.
 */
function assertEnvironmentWrite(subpath: string, body: unknown): void {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error(`settings write needs a body: ${JSON.stringify(subpath)}`);
  }
  const b = body as Record<string, unknown>;
  // AI-1268: `review` is only created, empty: no branch rule, no protection to weaken.
  // AI-1273: a protection rule names one App by its id, nothing else.
  if (subpath.endsWith("/deployment_protection_rules")) {
    const id = b.integration_id;
    if (
      Object.keys(b).join(",") !== "integration_id" ||
      !Number.isInteger(id) ||
      (id as number) < 1
    ) {
      throw new Error("a protection rule write names one App id only");
    }
    return;
  }
  if (subpath === `environments/${REVIEW_TOKEN_ENVIRONMENT}`) {
    if (Object.keys(b).length !== 0) throw new Error("the review environment is created empty");
    return;
  }
  if (subpath === `environments/${PREVIEW_DEPLOY_ENVIRONMENT}`) {
    if (Object.keys(b).length !== 0) throw new Error("the preview environment is created empty");
    return;
  }
  if (subpath.endsWith("/deployment-branch-policies")) {
    const keys = Object.keys(b).sort().join(",");
    const name = b.name;
    if (keys !== "name,type" || b.type !== "branch" || name !== "main") {
      throw new Error("an environment's branch rule is main, a plain branch");
    }
    return;
  }
  const terraform = TERRAFORM_BODIES[subpath.slice("environments/".length)];
  if (terraform) {
    if (!terraform.safeParse(b).success) throw new Error(`${subpath} is created only by its rules`);
    return;
  }
  const bad = Object.keys(b).filter((k) => !ENVIRONMENT_FIELDS.has(k));
  if (bad.length) throw new Error(`environment write may not set: ${bad.join(", ")}`);
  const typesOk =
    (b.wait_timer === undefined ||
      (Number.isInteger(b.wait_timer) && (b.wait_timer as number) >= 0)) &&
    (b.can_admins_bypass === undefined || typeof b.can_admins_bypass === "boolean") &&
    (b.prevent_self_review === undefined || typeof b.prevent_self_review === "boolean") &&
    (b.reviewers === undefined ||
      (Array.isArray(b.reviewers) &&
        b.reviewers.every(
          (r: unknown) =>
            typeof r === "object" &&
            r !== null &&
            Object.keys(r).sort().join(",") === "id,type" &&
            ["User", "Team"].includes((r as { type?: unknown }).type as string) &&
            Number.isInteger((r as { id?: unknown }).id),
        )));
  if (!typesOk) throw new Error("environment write carries a malformed protection");
  const policy = b.deployment_branch_policy as Record<string, unknown> | undefined;
  if (
    !policy ||
    Object.keys(policy).length !== 2 ||
    policy.protected_branches !== false ||
    policy.custom_branch_policies !== true
  ) {
    throw new Error("the agent environment must allow custom branch rules only");
  }
}

/** Repo fields a settings PATCH may never carry: renaming, moving, archiving or exposing it. */
const FORBIDDEN_REPO_FIELDS = [
  "name",
  "owner",
  "archived",
  "private",
  "visibility",
  "default_branch",
];

/**
 * Throws unless (`method`, `subpath`, `body`) is one of the platform files' settings writes (AI-429).
 * The subpath passes `assertSettingSubpath` first; a query is never allowed on a write.
 * @public Used by @andy/github through `exports.gen.ts`, which knip doesn't follow.
 */
export function assertSettingWrite(method: string, subpath: string, body: unknown): void {
  assertSettingSubpath(subpath);
  const allowed = SETTING_WRITES.some(
    ([path, methods]) => path.test(subpath) && methods.includes(method as RepoSettingMethod),
  );
  if (!allowed) throw new Error(`settings write not allowed: ${method} ${JSON.stringify(subpath)}`);
  if (subpath.startsWith("environments/")) assertEnvironmentWrite(subpath, body);
  if (subpath === "" && body !== null && typeof body === "object") {
    const bad = FORBIDDEN_REPO_FIELDS.filter((f) => f in body);
    if (bad.length) throw new Error(`settings write may not change: ${bad.join(", ")}`);
  }
}
