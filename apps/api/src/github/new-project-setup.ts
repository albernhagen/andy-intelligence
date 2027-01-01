import {
  AGENT_TOKEN_ENVIRONMENT,
  PREVIEW_DEPLOY_ENVIRONMENT,
  PREVIEW_TOKEN_ENVIRONMENT,
  REVIEW_TOKEN_ENVIRONMENT,
  type CodeHost,
  type Project,
  type RepoSettingRead,
  type WorkTracker,
} from "@andy/contracts";
import { baselineBranch, systemReasonOf } from "@andy/domain";
import { platformFilesSettings } from "./platform-files-settings";
import { BASELINE_REF, BASELINE_SOURCE, DATA_NOTE } from "./registration";
import { ROLLOUT_DEADLINE_MS, SettingsRollout } from "./settings-rollout";
import {
  createTerraformEnvironments,
  Refused,
  settingFailure,
  readWorkflows,
  terraformUses,
} from "./terraform-environments";

/**
 * A new project's repo setup when its platform files PR merges (AI-564, ADR-0216): the App applies the
 * platform GitHub settings (rulesets, Actions permissions with reusable workflows, labels,
 * security) and creates the `agent` environment, deployment branches `main` only, and the empty
 * `review` (AI-1268) and `preview` (AI-1299) environments, so Andy runs
 * neither `apply` nor `token`. The agent token sync (AI-565) then writes the environment's secret.
 * AI-1483 (ADR-0734): for a project that uses Terraform it also creates the environments its plans
 * and applies wait in (terraform-environments.ts).
 * A refusal flags one Needs-you ticket per project naming the missing permission and where it is
 * granted; the next platform files PR merge retries while it is open, and closes it once all is set.
 */

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "new-project-setup", ...fields }));
}

/** One open ticket per repo (a project can hold several), so one repo's result never settles another's. */
export const setupNeedsYouTitle = (repo: string) => `New repo setup not finished: ${repo}`;
const CLOSED = new Set(["done", "cancelled"]);
const ENV = `environments/${AGENT_TOKEN_ENVIRONMENT}`;
const POLICIES = `${ENV}/deployment-branch-policies`;
/** AI-1311: the preview check's environment; Andy creates it (preview-check.md), never this. */
const PREVIEW_CHECK_ENV = `environments/${PREVIEW_TOKEN_ENVIRONMENT}`;
/**
 * Environments created empty (any branch, no secret) and never changed after: the review jobs'
 * (AI-1268, ADR-0608) and the PR previews' (AI-1299, ADR-0636).
 */
const EMPTY_ENVIRONMENTS = [REVIEW_TOKEN_ENVIRONMENT, PREVIEW_DEPLOY_ENVIRONMENT];
/** The environments the App's secrets check guards (AI-1273, AI-1299); AI-1311 adds `preview-check` when it exists. */
const CHECKED_ENVIRONMENTS = [AGENT_TOKEN_ENVIRONMENT, ...EMPTY_ENVIRONMENTS];
const RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/github-app.md";
/** Where Andy grants Administration write (runbook github-app.md §8). */
export const ADMIN_GRANT_URL = `${RUNBOOK}#8-grant-the-settings-permissions-adr-0173`;
const ERROR_MAX = 300;
/** GitHub's words for a secondary rate limit or abuse block in a 403/429 body. */
const RATE_LIMIT = /rate limit|abuse/i;

export type EnvironmentResult = "ok" | "set" | "unsupported";

export type SetupOutcome =
  | { repo: string; result: "skipped"; reason: string }
  | { repo: string; result: "applied"; environment: EnvironmentResult }
  | { repo: string; result: "refused" | "failed"; error: string; ticket: string | null };

/** What wasn't set up. `terraform`: the Terraform environments' part; `only`: nothing else failed. */
type Unfinished = {
  result: "refused" | "failed";
  error: string;
  terraform?: { problems: string[]; only: boolean };
};

/** One setup attempt, before any Needs-you ticket. */
type Attempt =
  | { repo: string; result: "applied"; environment: EnvironmentResult }
  | ({ repo: string } & Unfinished);

type Host = Pick<
  CodeHost,
  | "readFile"
  | "readRepoSetting"
  | "writeRepoSetting"
  | "appAccess"
  | "listChangedFiles"
  | "listCommitsBetween"
  | "listFiles"
>;
type Tracker = Pick<WorkTracker, "listTickets" | "createTicket" | "updateTicket">;

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);

/** Optional seams: the time box, the clock, and the settings writer (tests). */
export interface NewProjectSetupOptions {
  /**
   * AI-1273: the App's id, named as each token environment's protection rule (the secrets
   * check, ADR-0596). Null or absent: the rule step is skipped and logged.
   */
  appId?: () => Promise<string | null>;
  deadlineMs?: number;
  now?: () => Date;
  settings?: Pick<SettingsRollout, "configAt" | "applyTo">;
}

export class NewProjectSetup {
  private readonly rollout: Pick<SettingsRollout, "configAt" | "applyTo">;
  private readonly deadlineMs: number;
  private readonly appId: () => Promise<string | null>;
  private readonly now: () => Date;
  private readonly codeHost: Host;
  /**
   * GitHub answered a settings call with a rate limit or abuse block (403/429 naming it): a 403
   * then isn't a missing permission. Reset per merge.
   */
  private rateLimited = false;
  /** GitHub refused a settings call for lack of permission (401, or a 403 not naming a limit). */
  private denied = false;

  constructor(
    host: Host,
    private readonly tracker: Tracker,
    opts: NewProjectSetupOptions = {},
  ) {
    this.appId = opts.appId ?? (() => Promise.resolve(null));
    this.deadlineMs = opts.deadlineMs ?? ROLLOUT_DEADLINE_MS;
    this.now = opts.now ?? (() => new Date());
    // Every settings answer passes `watch`, the rollout's included.
    const watch = (res: RepoSettingRead | null) => {
      if (res && (res.status === 401 || res.status === 403 || res.status === 429)) {
        const limited = RATE_LIMIT.test(JSON.stringify(res.data ?? ""));
        if (limited || res.status === 429) this.rateLimited = true;
        else this.denied = true;
      }
      return res;
    };
    this.codeHost = {
      readFile: (...a) => host.readFile(...a),
      listFiles: (...a) => host.listFiles(...a),
      appAccess: (...a) => host.appAccess(...a),
      // Not used here; SettingsRollout's merge follow-ups (AI-577) need them.
      listChangedFiles: (...a) => host.listChangedFiles(...a),
      listCommitsBetween: (...a) => host.listCommitsBetween(...a),
      readRepoSetting: async (...a) => watch(await host.readRepoSetting(...a)),
      writeRepoSetting: async (...a) => watch(await host.writeRepoSetting(...a)),
    };
    // The release rollout's writer, for one repo; it never lists projects here.
    this.rollout =
      opts.settings ??
      new SettingsRollout(this.codeHost, { ...tracker, listProjects: () => Promise.resolve([]) });
  }

  /**
   * A PR from `headRef` merged into `repo`'s default branch. Acts only on the App's platform files PRs:
   * the registration PR does everything; an update PR checks the token environments (AI-1274:
   * `review` and both secrets check rules reach repos set up before them) and redoes the
   * settings only while the project's setup ticket is open (a retry). Never throws.
   */
  async baselineMerged(project: Project, repo: string, headRef: string): Promise<SetupOutcome> {
    this.rateLimited = false;
    this.denied = false;
    const branch = baselineBranch(headRef);
    if (!branch) return { repo, result: "skipped", reason: "not a platform files PR" };
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()) {
      return { repo, result: "skipped", reason: "the platform source repo keeps its own settings" };
    }
    try {
      // The two reads that decide whether to act share the time box too.
      const [open, env] = await this.bounded(
        Promise.all([this.openTicket(project, repo), this.read(repo, ENV)]),
      );
      // An update PR's settings are the update merge's own job (AI-577): here only the
      // environment, unless this is a retry (a setup ticket is open), which redoes everything so
      // the ticket closes only once the settings are applied too.
      const settings = branch.kind === "registration" || open !== null;
      const outcome = await this.withDeadline(repo, (stop) =>
        this.setUp(project, repo, settings, env, stop),
      );
      if (outcome.result === "applied") {
        if (open) await this.close(project, open.id);
        log("INFO", "new repo set up", { repo, environment: outcome.environment });
        return outcome;
      }
      const ticket = await this.needsYou(project, repo, outcome, open);
      log("WARNING", "new repo setup not finished", { repo, result: outcome.result });
      return { ...outcome, ticket };
    } catch (err) {
      const error = errorText(err);
      log("ERROR", "new repo setup failed", { repo, error });
      return { repo, result: "failed", error, ticket: null };
    }
  }

  private async setUp(
    project: Project,
    repo: string,
    settings: boolean,
    env: RepoSettingRead,
    stop: { expired: boolean },
  ): Promise<Attempt> {
    // Each part is tried even if the other fails: the environment doesn't depend on the settings.
    const problems: string[] = [];
    let refused = false;
    if (settings) {
      try {
        // Always the source's main (protected): a branch name could point at an older, weaker
        // commit, even one on main (security review).
        const config = await this.rollout.configAt(BASELINE_REF);
        const sections = await this.rollout.applyTo(repo, config, stop);
        for (const s of sections.filter((x) => x.status !== "ok")) {
          problems.push(`${s.section}: ${s.status}${s.error ? ` (${s.error})` : ""}`);
          // Only a 401/403 is a missing permission; another unreadable answer is a plain failure.
          refused ||= /HTTP 40[13]/.test(s.error ?? "");
        }
      } catch (err) {
        const error = errorText(err);
        problems.push(error);
        refused ||= /HTTP 40[13]/.test(error);
      }
    }
    let environment: EnvironmentResult = "ok";
    try {
      environment = await this.ensureEnvironment(repo, env, stop);
    } catch (err) {
      refused ||= err instanceof Refused;
      problems.push(errorText(err));
    }
    const terraform = await this.terraform(project, repo, stop);
    refused ||= terraform.refused;
    if (problems.length > 0 || terraform.problems.length > 0)
      return { repo, ...this.unfinished(problems, terraform.problems, refused) };
    return { repo, result: "applied", environment };
  }

  /** What to report: `problems` from the settings and token environments, `terraform`'s apart. */
  private unfinished(problems: string[], terraform: string[], refused: boolean): Unfinished {
    const only = problems.length === 0;
    const error = (only ? terraform : problems).join("; ").slice(0, ERROR_MAX);
    // Only a refusal that names no rate limit is a missing permission; a rate limit is noted.
    const missing = refused && (this.denied || !this.rateLimited);
    const text = this.rateLimited ? `GitHub rate limit seen; ${error}` : error;
    const limited = this.rateLimited ? ["GitHub rate limit seen: this may pass on a retry"] : [];
    return {
      result: missing ? "refused" : "failed",
      error: text.slice(0, ERROR_MAX),
      ...(terraform.length > 0
        ? { terraform: { problems: [...limited, ...terraform], only } }
        : {}),
    };
  }

  /**
   * AI-1483 (ADR-0734): the environments Terraform plans and applies wait in, for a project that
   * deploys with Terraform or whose workflows on main name one. Never throws.
   */
  private async terraform(
    project: Project,
    repo: string,
    stop: { expired: boolean },
  ): Promise<{ problems: string[]; refused: boolean }> {
    try {
      const needed =
        platformFilesSettings(project).deployKind !== "none" ||
        terraformUses(await readWorkflows(this.codeHost, repo, "main")).length > 0;
      if (!needed) return { problems: [], refused: false };
      const appId = Number(await this.appId());
      const out = await createTerraformEnvironments({
        read: (subpath) => this.read(repo, subpath),
        write: (method, subpath, body) => this.write(repo, method, subpath, body, stop),
        finish: (method, subpath, body) =>
          this.write(repo, method, subpath, body, { expired: false }),
        appId: Number.isInteger(appId) && appId > 0 ? appId : null,
      });
      if (out.created.length > 0)
        log("INFO", "Terraform environments created", { repo, environments: out.created });
      return { ...out, problems: out.problems.map((p) => p.slice(0, ERROR_MAX)) };
    } catch (err) {
      const problem = `Terraform environments: ${errorText(err)}`;
      return { problems: [problem], refused: err instanceof Refused };
    }
  }

  /**
   * The `agent` environment, deployment branches by custom rule, with exactly the rule `main`
   * (as the CLI's `ensureAgentEnvironment`). Keeps protections Andy added; leaves other rules in
   * place (the setup check then reads "not main only"). 404/422 on create: GitHub has no
   * environments for the repo (private on Free), so agent runs read the repo secret.
   */
  private async ensureEnvironment(
    repo: string,
    env: RepoSettingRead,
    stop: { expired: boolean },
  ): Promise<EnvironmentResult> {
    let changed = false;
    if (env.status !== 200 && env.status !== 404) {
      throw settingFailure(env, `read environment ${AGENT_TOKEN_ENVIRONMENT}`);
    }
    const data = env.data as EnvData;
    if (env.status === 404 || data?.deployment_branch_policy?.custom_branch_policies !== true) {
      const put = await this.write(
        repo,
        "PUT",
        ENV,
        {
          ...(env.status === 200 ? keptProtections(data) : {}),
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        },
        stop,
      );
      if (put.status === 404 || put.status === 422) return "unsupported";
      if (put.status !== 200)
        throw settingFailure(put, `create environment ${AGENT_TOKEN_ENVIRONMENT}`);
      changed = true;
    }
    const policies = await this.read(repo, POLICIES);
    if (policies.status !== 200) throw settingFailure(policies, "read its branch rules");
    const rules =
      (policies.data as { branch_policies?: { name?: string; type?: string }[] } | null)
        ?.branch_policies ?? [];
    if (!rules.some((p) => p.name === "main" && (p.type ?? "branch") === "branch")) {
      const add = await this.write(repo, "POST", POLICIES, { name: "main", type: "branch" }, stop);
      if (add.status !== 200) throw settingFailure(add, "add branch rule main");
      changed = true;
    }
    // AI-1268, AI-1299: `review` and `preview`. Only created, never changed: protections Andy
    // adds there stay. The agent token sync then writes `review`'s secret; `preview` holds none.
    for (const name of EMPTY_ENVIRONMENTS) {
      changed = (await this.ensureEmptyEnvironment(repo, name, stop)) || changed;
    }
    const ruled = [...CHECKED_ENVIRONMENTS];
    // AI-1311: `preview-check` holds the model credential too, so it gets the same rule when it
    // exists; it is never created here.
    const preview = await this.read(repo, PREVIEW_CHECK_ENV);
    if (preview.status === 200) ruled.push(PREVIEW_TOKEN_ENVIRONMENT);
    else if (preview.status !== 404)
      throw settingFailure(preview, `read environment ${PREVIEW_TOKEN_ENVIRONMENT}`);
    for (const name of ruled) {
      changed = (await this.ensureSecretsCheck(repo, name, stop)) || changed;
    }
    return changed ? "set" : "ok";
  }

  /** Creates environment `name` with no settings when the repo lacks it; true when it did. */
  private async ensureEmptyEnvironment(
    repo: string,
    name: string,
    stop: { expired: boolean },
  ): Promise<boolean> {
    const path = `environments/${name}`;
    const env = await this.read(repo, path);
    if (env.status === 200) return false;
    if (env.status !== 404) throw settingFailure(env, `read environment ${name}`);
    const put = await this.write(repo, "PUT", path, {}, stop);
    if (put.status !== 200) throw settingFailure(put, `create environment ${name}`);
    return true;
  }

  /**
   * AI-1273 (ADR-0596): the App as the environment's custom protection rule, so a job gets its
   * token only once the secrets check approves the run. Added when missing; other rules stay.
   */
  private async ensureSecretsCheck(
    repo: string,
    name: string,
    stop: { expired: boolean },
  ): Promise<boolean> {
    const appId = Number(await this.appId());
    if (!Number.isInteger(appId) || appId < 1) {
      log("WARNING", "secrets check rule skipped: no App id", { repo, environment: name });
      return false;
    }
    const path = `environments/${name}/deployment_protection_rules`;
    const rules = await this.read(repo, path);
    // 404/422: GitHub offers no custom rules here (a private repo off Enterprise), like an
    // environment it can't create: the token stays behind the branch rule alone.
    if (rules.status === 404 || rules.status === 422) {
      log("WARNING", "secrets check rule unsupported", { repo, environment: name });
      return false;
    }
    if (rules.status !== 200) throw settingFailure(rules, `read ${name}'s protection rules`);
    const listed =
      (rules.data as { custom_deployment_protection_rules?: { app?: { id?: number } }[] } | null)
        ?.custom_deployment_protection_rules ?? [];
    if (listed.some((r) => r.app?.id === appId)) return false;
    const add = await this.write(repo, "POST", path, { integration_id: appId }, stop);
    // Only the read says "unsupported": a 422 here can mean a wrong App id, so it fails loudly.
    if (add.status !== 201 && add.status !== 200) {
      throw settingFailure(add, `add the secrets check to ${name}`);
    }
    return true;
  }

  private async read(repo: string, subpath: string): Promise<RepoSettingRead> {
    const res = await this.codeHost.readRepoSetting(repo, subpath);
    if (!res) throw new Error(`the App isn't installed on ${repo}`);
    return res;
  }

  private async write(
    repo: string,
    method: "PUT" | "POST",
    subpath: string,
    body: object,
    stop: { expired: boolean },
  ): Promise<RepoSettingRead> {
    if (stop.expired) throw new Error("deadline passed: write skipped");
    const res = await this.codeHost.writeRepoSetting(repo, method, subpath, body);
    if (!res) throw new Error(`the App isn't installed on ${repo}`);
    return res;
  }

  /** `work` within the time box, else throws (the caller logs and reports `failed`). */
  private async bounded<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`not read within ${this.deadlineMs / 1000} s`)),
        this.deadlineMs,
      );
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async withDeadline(
    repo: string,
    work: (stop: { expired: boolean }) => Promise<Attempt>,
  ): Promise<Attempt> {
    const stop = { expired: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        stop.expired = true;
        resolve("timeout");
      }, this.deadlineMs);
    });
    try {
      const out = await Promise.race([work(stop), timeout]);
      if (out === "timeout") {
        return { repo, result: "failed", error: `not done within ${this.deadlineMs / 1000} s` };
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }

  private async openTicket(project: Project, repo: string) {
    const flagged = await this.tracker.listTickets(project.id, { needsAttention: true });
    return (
      flagged.find(
        (t) =>
          t.title.toLowerCase() === setupNeedsYouTitle(repo).toLowerCase() &&
          !t.archived &&
          !CLOSED.has(t.stage),
      ) ?? null
    );
  }

  /** All set: the open ticket leaves Needs-you and is done. Logged, never thrown. */
  private async close(project: Project, ticketId: string) {
    try {
      await this.tracker.updateTicket(
        project.id,
        ticketId,
        {
          fields: { needsAttention: false, needsYouReason: null },
          stage: { to: "done", forced: true, reason: "The App finished the repo's setup." },
        },
        "system",
      );
    } catch (err) {
      log("ERROR", "new repo setup ticket not closed", {
        projectId: project.id,
        error: errorText(err),
      });
    }
  }

  /**
   * One Needs-you ticket per project: what wasn't set and why, and for a refusal the permission
   * and where it is granted. An open one is rewritten, never a second added.
   */
  private async needsYou(
    project: Project,
    repo: string,
    outcome: Unfinished,
    open: { id: string; key: string } | null,
  ): Promise<string | null> {
    try {
      const access = await this.codeHost.appAccess(repo).catch(() => null);
      const refused = outcome.result === "refused";
      const body = [
        ...(outcome.terraform?.only
          ? []
          : [
              `The App couldn't finish setting up ${repo} after its platform files PR merged: the platform GitHub settings (rulesets, Actions permissions, labels) and the \`${AGENT_TOKEN_ENVIRONMENT}\` environment (main only).`,
              "",
              `- ${repo}: ${outcome.error}`,
              "",
            ]),
        ...terraformLines(repo, outcome.terraform?.problems ?? []),
        "",
        refused
          ? `The GitHub App lacks **Administration: Read and write** on the repo (or, where a secret name couldn't be read, **Environments: Read and write**, [§10](${RUNBOOK}#10-grant-secrets-and-environments-write-adr-0212)). Grant it in the App's settings ([runbook github-app.md §8](${ADMIN_GRANT_URL}))${access ? `, then accept it on [the installation page](${access.acceptUrl})` : ""}.`
          : "Fix the cause above.",
        "",
        "Then retry: open the App's update PR in project settings → Platform files and merge it. The App sets the repo up again and closes this ticket once everything is set. If you fixed it all in the browser, you can close it yourself.",
        "",
        DATA_NOTE,
      ].join("\n");
      const note = refused
        ? "The GitHub App lacks Administration write: grant it (runbook github-app.md §8), then merge the next platform files PR."
        : "The App couldn't set up the new repo: the description says what failed.";
      const reason = systemReasonOf("todo", note, this.now());
      if (open) {
        await this.tracker.updateTicket(
          project.id,
          open.id,
          { fields: { body, needsYouReason: reason } },
          "system",
        );
        return open.key;
      }
      const created = await this.tracker.createTicket(
        project.id,
        {
          title: setupNeedsYouTitle(repo),
          type: "chore",
          body,
          needsAttention: true,
          needsYouReason: reason,
        },
        "system",
      );
      return created.key;
    } catch (err) {
      log("ERROR", "new repo setup needs-you ticket not written", {
        projectId: project.id,
        error: errorText(err),
      });
      return null;
    }
  }
}

/** The Terraform environments' own part of the ticket (AI-1483): which, why, and where to fix it. */
function terraformLines(repo: string, problems: string[]): string[] {
  if (problems.length === 0) return [];
  return [
    `Some of ${repo}'s GitHub environments for Terraform plans and applies aren't right. The App creates a missing one and never changes one that exists. Fix each in [the repo's environments](https://github.com/${repo}/settings/environments):`,
    "",
    ...problems.map((p) => `- ${p}`),
  ];
}

type EnvData = {
  deployment_branch_policy?: { custom_branch_policies?: unknown } | null;
  protection_rules?: {
    type?: string;
    wait_timer?: number;
    prevent_self_review?: boolean;
    reviewers?: { type?: string; reviewer?: { id?: number } }[];
  }[];
  can_admins_bypass?: boolean;
} | null;

/** Protections an existing environment keeps when its branch rule is replaced (as the CLI). */
function keptProtections(env: EnvData): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const rule of env?.protection_rules ?? []) {
    if (rule.type === "wait_timer" && typeof rule.wait_timer === "number") {
      body.wait_timer = rule.wait_timer;
    }
    if (rule.type === "required_reviewers") {
      body.reviewers = (rule.reviewers ?? [])
        .filter((r) => (r.type === "User" || r.type === "Team") && Number.isInteger(r.reviewer?.id))
        .map((r) => ({ type: r.type, id: r.reviewer?.id }));
      if (typeof rule.prevent_self_review === "boolean") {
        body.prevent_self_review = rule.prevent_self_review;
      }
    }
  }
  if (typeof env?.can_admins_bypass === "boolean") body.can_admins_bypass = env.can_admins_bypass;
  return body;
}
