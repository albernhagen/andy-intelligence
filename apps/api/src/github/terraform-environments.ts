import {
  APPLY_APPROVAL_ENVIRONMENT,
  APPLY_ENVIRONMENT,
  PLAN_APPROVAL_ENVIRONMENT,
  PLAN_ENVIRONMENT,
  TERRAFORM_ENVIRONMENTS,
  type CodeHost,
  type DeployKind,
  type RepoSettingRead,
  type TerraformEnvironment,
} from "@andy/contracts";
import {
  BASELINE_FILES,
  isBaselineSource,
  terraformEnvironmentUses,
  type TerraformEnvironmentFact,
  type TerraformEnvironmentUse,
  type WorkflowFile,
} from "@andy/domain";
import {
  environmentDifference,
  environmentSettings,
  type FoundEnvironment,
} from "../../../../platform/baseline/apply-environments.mjs";

/**
 * The GitHub environments a project's Terraform runs in (AI-1483, ADR-0734): `plan-approval` and
 * `plan` for a PR's plan, `apply-approval` and `apply` for merged changes. New-project setup
 * creates the missing ones when a platform files PR merges (`createTerraformEnvironments`); the
 * setup page reads them live (`readTerraformFacts`). One that exists is never changed, only
 * compared. The rules live in `platform/baseline/apply-environments.mjs`, shared with the scripts.
 */

const WORKFLOWS = ".github/workflows";
/** Cap on workflow files read (ADR-0028); the platform's own every-repo ones aren't read. */
const MAX_WORKFLOWS = 60;
const LIST = "per_page=100";
const ORG_OWNER =
  "the repository's owner is an organization, so the App can't tell who approves; create it in the browser with one person as its required reviewer";

/** Thrown when GitHub refuses a call for lack of permission (401/403). */
export class Refused extends Error {}

/** An unexpected answer as an error, with GitHub's reason: `Refused` for a missing permission. */
export function settingFailure(res: RepoSettingRead, what: string): Error {
  const why = (res.data as { message?: unknown } | null)?.message;
  const text = `${what}: HTTP ${res.status}${typeof why === "string" ? ` (${why.slice(0, 150)})` : ""}`;
  return res.status === 401 || res.status === 403 ? new Refused(text) : new Error(text);
}

type Read = (subpath: string) => Promise<RepoSettingRead>;
type Write = (method: "PUT" | "POST", subpath: string, body: object) => Promise<RepoSettingRead>;

/** `read`'s data, or a throw naming what was read. */
async function mustRead(read: Read, subpath: string, what: string): Promise<unknown> {
  const res = await read(subpath);
  if (res.status !== 200) throw settingFailure(res, `read ${what}`);
  return res.data;
}

/**
 * The repo's own workflow files on `ref`, read once for every question asked of them. The every-repo
 * platform files are left out by name, to save the calls: ours name no Terraform environment and don't
 * deploy. A repo's own file under such a name is missed; the Deploy environments step says so.
 * `files`: the folder's names, when already listed.
 */
export async function readWorkflows(
  host: Pick<CodeHost, "listFiles" | "readFile">,
  repo: string,
  ref: string,
  files?: string[] | null,
): Promise<WorkflowFile[]> {
  const listed = files === undefined ? await host.listFiles(repo, WORKFLOWS, ref) : files;
  const names = (listed ?? []).filter(
    (n) =>
      /\.ya?ml$/.test(n) && !(BASELINE_FILES as readonly string[]).includes(`${WORKFLOWS}/${n}`),
  );
  if (names.length > MAX_WORKFLOWS)
    throw new Error(`more than ${MAX_WORKFLOWS} workflow files: too many to look through`);
  return Promise.all(
    names.map(async (name) => ({
      name,
      text: await host.readFile(repo, `${WORKFLOWS}/${name}`, ref),
    })),
  );
}

/** Each workflow job that runs in a Terraform environment. */
export const terraformUses = (workflows: readonly WorkflowFile[]): TerraformEnvironmentUse[] =>
  workflows.flatMap(({ text }) => (text === null ? [] : terraformEnvironmentUses(text)));

/** The repo owner's account id, who approves; null when an organization owns the repo. */
async function ownerId(read: Read): Promise<number | null> {
  const data = (await mustRead(read, "", "the repository")) as {
    owner?: { id?: unknown; type?: unknown };
  } | null;
  const owner = data?.owner;
  if (owner?.type === "Organization") return null;
  if (owner?.type !== "User" || typeof owner.id !== "number")
    throw new Error("GitHub didn't say who owns the repository");
  return owner.id;
}

/** The environment as GitHub holds it now, or null when there is none. */
async function find(
  read: Read,
  env: TerraformEnvironment,
  appId: number | null,
): Promise<(FoundEnvironment & { secrets: string[] }) | null> {
  const path = `environments/${env}`;
  const res = await read(path);
  if (res.status === 404) return null;
  if (res.status !== 200) throw settingFailure(res, `read environment ${env}`);
  const data = (res.data ?? {}) as FoundEnvironment["data"];
  const found: FoundEnvironment = { data };
  // With no branch rules there is no list to read.
  if (data.deployment_branch_policy?.custom_branch_policies === true) {
    const list = (await mustRead(
      read,
      `${path}/deployment-branch-policies?${LIST}`,
      `${env}'s branch rules`,
    )) as { branch_policies?: { name?: string; type?: string }[] } | null;
    // A tag rule isn't the branch it is named after.
    found.branches = (list?.branch_policies ?? []).map((p) =>
      (p.type ?? "branch") === "branch" ? (p.name ?? "") : `${p.type} ${p.name}`,
    );
  }
  if (env === PLAN_ENVIRONMENT) {
    const rules = await read(`${path}/deployment_protection_rules`);
    // 404/422: GitHub offers no custom rules on this repo, so the check isn't on it.
    if (![200, 404, 422].includes(rules.status))
      throw settingFailure(rules, `read ${env}'s protection rules`);
    const listed = (
      rules.data as {
        custom_deployment_protection_rules?: { enabled?: boolean; app?: { id?: number } }[];
      } | null
    )?.custom_deployment_protection_rules;
    found.secretsCheck =
      rules.status === 200 &&
      appId !== null &&
      (listed ?? []).some((r) => r.app?.id === appId && r.enabled !== false);
  }
  const secrets = (await mustRead(read, `${path}/secrets?${LIST}`, `${env}'s secret names`)) as {
    secrets?: { name?: string }[];
  } | null;
  return { ...found, secrets: secretNames(secrets) };
}

const secretNames = (data: { secrets?: { name?: string }[] } | null) =>
  (data?.secrets ?? []).flatMap((s) => (s.name ? [s.name] : []));

const needsReviewer = (env: TerraformEnvironment) =>
  env === PLAN_APPROVAL_ENVIRONMENT || env === APPLY_APPROVAL_ENVIRONMENT;

/** Tries at the write that completes a new environment: GitHub's 5xx answers are often one-offs. */
const FINISH_TRIES = 3;

/**
 * The write that completes a new environment; the error to report when it keeps failing, else
 * null. The environment then stays half made, and a later merge can't tell it from one somebody
 * made that way: Andy finishes it, so the error says so.
 */
async function complete(
  finish: Write,
  subpath: string,
  body: object,
  what: string,
): Promise<Error | null> {
  let failure: Error | null = null;
  for (let i = 0; i < FINISH_TRIES && !(failure instanceof Refused); i++) {
    try {
      const res = await finish("POST", subpath, body);
      if (res.status === 200 || res.status === 201) return null;
      failure = settingFailure(res, what);
    } catch (err) {
      failure = new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const text = `created, but the App couldn't ${failure?.message}. It won't change it again: finish it in the browser`;
  return failure instanceof Refused ? new Refused(text) : new Error(text);
}

/** Creates one missing environment, its rules included; null, or why it stayed half made. */
async function create(
  write: Write,
  finish: Write,
  env: TerraformEnvironment,
  owner: number | null,
  appId: number | null,
): Promise<Error | null> {
  const path = `environments/${env}`;
  const put = await write("PUT", path, environmentSettings(env, owner));
  if (put.status !== 200) throw settingFailure(put, "create it");
  if (env === PLAN_ENVIRONMENT) {
    const rule = { integration_id: appId };
    return complete(finish, `${path}/deployment_protection_rules`, rule, "add its secrets check");
  }
  if (env === APPLY_ENVIRONMENT || env === APPLY_APPROVAL_ENVIRONMENT) {
    const main = { name: "main", type: "branch" };
    return complete(finish, `${path}/deployment-branch-policies`, main, "limit it to main");
  }
  return null;
}

export interface TerraformEnvironmentsResult {
  created: TerraformEnvironment[];
  /** One line per environment that isn't as it should be: why, for Needs-you. */
  problems: string[];
  /** GitHub refused a call for lack of permission. */
  refused: boolean;
}

/**
 * Creates each missing environment with its rules and reads it back. One that exists is left as
 * it is; how it differs is a problem to report. One failure doesn't stop the others.
 */
export async function createTerraformEnvironments(input: {
  read: Read;
  write: Write;
  /** Writes the rest of an environment already begun, so a time limit doesn't leave it half made. */
  finish: Write;
  appId: number | null;
}): Promise<TerraformEnvironmentsResult> {
  const { read, write, finish, appId } = input;
  const result: TerraformEnvironmentsResult = { created: [], problems: [], refused: false };
  const owner = await ownerId(read);
  for (const env of TERRAFORM_ENVIRONMENTS) {
    try {
      const before = await find(read, env, appId);
      if (before) {
        const difference = environmentDifference(env, before, owner);
        if (difference)
          result.problems.push(`${env} exists and was left as it is, but ${difference}`);
        continue;
      }
      if (owner === null && needsReviewer(env)) throw new Error(ORG_OWNER);
      if (appId === null && env === PLAN_ENVIRONMENT)
        throw new Error("the App's id is unknown, so its secrets check can't be added");
      const unfinished = await create(write, finish, env, owner, appId);
      const after = await find(read, env, appId).catch((err: unknown) => {
        throw unfinished ?? err;
      });
      // What GitHub holds decides: a write that answered an error may still have gone through.
      const wrong = after ? environmentDifference(env, after, owner) : "it isn't there";
      if (wrong) throw unfinished ?? new Error(`GitHub didn't store it as asked: ${wrong}`);
      result.created.push(env);
    } catch (err) {
      result.refused ||= err instanceof Refused;
      result.problems.push(`${env}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

/** What the setup page shows: each environment as GitHub holds it. Empty: the repo uses none. */
export async function readTerraformFacts(
  host: Pick<CodeHost, "readRepoSetting">,
  repo: { name: string; workflows: readonly WorkflowFile[] },
  deployKind: DeployKind,
  appId: number | null,
): Promise<TerraformEnvironmentFact[]> {
  const uses = terraformUses(repo.workflows);
  if (deployKind === "none" && uses.length === 0) return [];
  const read = async (subpath: string) => {
    const res = await host.readRepoSetting(repo.name, subpath);
    if (!res) throw new Error("the GitHub App can't see the repo");
    return res;
  };
  const [owner, repoSecrets] = await Promise.all([
    ownerId(read),
    mustRead(read, `actions/secrets?${LIST}`, "the repo's secret names"),
  ]);
  const shared = secretNames(repoSecrets as { secrets?: { name?: string }[] } | null);
  return Promise.all(
    TERRAFORM_ENVIRONMENTS.map(async (env) => {
      const found = await find(read, env, appId);
      const has = new Set([...shared, ...(found?.secrets ?? [])]);
      const used = uses.filter((u) => u.environment === env).flatMap((u) => u.secrets);
      const missingSecrets = [...new Set(used)].filter((s) => !has.has(s));
      return { name: env, ...stateOf(repo.name, env, found, owner), missingSecrets };
    }),
  );
}

/** Whether an environment is right, the App's to create, or Andy's to fix. */
function stateOf(
  repo: string,
  env: TerraformEnvironment,
  found: FoundEnvironment | null,
  owner: number | null,
): Pick<TerraformEnvironmentFact, "state" | "detail"> {
  if (found) {
    const detail = environmentDifference(env, found, owner);
    return detail ? { state: "needs_andy", detail } : { state: "right", detail: null };
  }
  if (isBaselineSource(repo))
    return { state: "needs_andy", detail: "missing, and the App never changes this repo" };
  if (owner === null && needsReviewer(env)) return { state: "needs_andy", detail: ORG_OWNER };
  return { state: "app_creates", detail: null };
}
