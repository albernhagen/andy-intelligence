import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AGENT_TOKEN_SECRET_PATHS,
  MarkStepBody,
  Onboarding,
  notFound,
  type AgentTokenSyncLedger,
  type CodeHost,
  type DeployKind,
  type DeploymentStore,
  type EventActor,
  type MarkableStepKey,
  type Project,
  type ProvingRefine,
  type Run,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  AGENT_ENVIRONMENT,
  AGENT_RUN_WORKFLOW,
  ONBOARDING_DIRS,
  SOURCE_DIRS,
  isBaselineSource,
  agentTokenFact,
  type AgentTokenFact,
  baselinePrFact,
  missingBaselineFiles,
  type BaselinePrFact,
  PROTECT_MAIN_RULESET,
  onboarding,
  type OnboardingRepoFacts,
  deployWorkflows,
  startedDirectly,
  type ProjectService,
  type PullsReviewed,
  type ReviewDispatches,
  type RoutingSettings,
  type SettingFact,
  type WorkflowFile,
} from "@andy/domain";
import { signedIn, type AuthEnv } from "./auth";
import { platformFilesSettings } from "./github/platform-files-settings";
import { BASELINE_SOURCE } from "./github/registration";
import { readTerraformFacts, readWorkflows } from "./github/terraform-environments";
import type { RouteModule } from "./services";
import { readWorkflowYaml } from "./workflow-checks";

/**
 * A managed project's onboarding (AI-381): every step of runbook `managed-project.md` with its
 * status, for the setup path and MCP `project_setup`. The steps are decided by the domain from
 * facts read here: the repo, its folder listings and settings through the `CodeHost` port, cached
 * per project, plus the project's refine tasks. At most 101 code-host calls (ADR-0028, tested):
 * 16 for the repo; 10 only while a platform file is missing (7 for the platform files PR, 3 for
 * the source repo's folders); up to 60 for the project's own workflow files, read for every project
 * to see whether one names a Terraform environment (AI-1483) or deploys (AI-1505); and 15 only
 * with Terraform, for the owner, the secret names and the four environments. So at most 86 without
 * Terraform.
 * The platform files' source repo lists up to three more folders while a file is missing (AI-747).
 * Read-only toward the code host: no step is run, no secret or token is read. Actions settings
 * read only once the App has Administration, and the reviewer token is proven by a finished
 * review (AI-446); until then Andy marks those steps done, owner only.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

/** How long a code-host read is reused (ADR-0028): polls and reloads within it cost nothing. */
export const ONBOARDING_CACHE_MS = 60_000;
/** "Check again" reads afresh only when the cached read is at least this old. */
export const ONBOARDING_REFRESH_MIN_MS = 10_000;
/** Refine tasks looked at for the proving refine: the last 90 days, at most this many. */
export const REFINE_LOOKBACK_RUNS = 50;
const REFINE_LOOKBACK_MS = 90 * 24 * 60 * 60_000;
/**
 * When the window read was capped and held no succeeded refine, at most this many tickets
 * (those that left Backlog first) are asked for their own runs, one read each,
 * side by side: other steps' runs can't hide a refine then. A project with no more tickets than
 * this is read whole, so its answer is certain.
 */
export const REFINE_TICKET_PROBES = 20;
/** Cap on a code-host error shown in a check's detail (ADR-0028). */
const ERROR_MAX = 200;
/** Cached projects at most; the oldest entry goes first. */
const CACHE_MAX = 100;

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "onboarding", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);

/** One settings read: the value, or why it couldn't be read (a refusal is never "not set"). */
async function setting<T>(
  host: CodeHost,
  repo: string,
  subpath: string,
  decide: (status: number, data: unknown) => T,
): Promise<SettingFact<T>> {
  try {
    const read = await host.readRepoSetting(repo, subpath);
    if (!read) return { kind: "unknown", error: "the GitHub App can't see the repo" };
    if (read.status === 401 || read.status === 403) {
      return { kind: "unknown", error: `the GitHub App may not read ${subpath}` };
    }
    if (read.status !== 200 && read.status !== 404) {
      return { kind: "unknown", error: `${subpath} answered ${read.status}` };
    }
    return { kind: "read", value: decide(read.status, read.data) };
  } catch (err) {
    return { kind: "unknown", error: errorText(err) };
  }
}

/**
 * Whether the repo and its `agent` environment hold the agent token's secret (AI-565): names
 * only, never a value. A refused read names the grant and its runbook step (ADR-0212).
 */
async function secretFacts(
  host: CodeHost,
  repo: string,
): Promise<SettingFact<{ repo: boolean; environment: boolean; review: boolean }>> {
  const grant = (what: string) =>
    `the GitHub App may not read ${what} secrets: grant it ${what === "repo" ? "Secrets" : "Environments"} (runbook github-app.md §10)`;
  const repoSecret = await setting(host, repo, AGENT_TOKEN_SECRET_PATHS.repo, (s) => s === 200);
  if (repoSecret.kind === "unknown") {
    return {
      kind: "unknown",
      error: repoSecret.error.includes("may not read") ? grant("repo") : repoSecret.error,
    };
  }
  const envSecret = await setting(host, repo, AGENT_TOKEN_SECRET_PATHS.agent, (s) => s === 200);
  if (envSecret.kind === "unknown") {
    return {
      kind: "unknown",
      error: envSecret.error.includes("may not read") ? grant("environment") : envSecret.error,
    };
  }
  // AI-1274: the review agents' secret once the repo-level one is gone; unreadable counts as unset.
  const reviewSecret = await setting(host, repo, AGENT_TOKEN_SECRET_PATHS.review, (s) => s === 200);
  return {
    kind: "read",
    value: {
      repo: repoSecret.value,
      environment: envSecret.value,
      review: reviewSecret.kind === "read" && reviewSecret.value,
    },
  };
}

/** The repo's newest pull-request comments, one page (ADR-0028). */
const REVIEW_COMMENTS = "issues/comments?sort=updated&direction=desc&per_page=30";
/** A review agent's finished review: its marker, then the head it reviewed (`review-gate.mjs`). */
const REVIEW_DONE =
  /^<!-- (security|adversarial)-review -->\r?\n<!-- reviewed-sha: [0-9a-f]{40} -->/;

/**
 * Whether a review agent finished a review: a comment by the repo's own Actions bot that starts
 * with a review marker and the reviewed sha, which is written only when the agent ran (so the
 * reviewer token is set and works). Comment text is untrusted: only the author and that fixed
 * prefix are read, and nothing from it is shown. A comment on one of `fromMain`, the PRs reviewed
 * from the default branch, doesn't count: the PR's own workflow can write it (AI-1518).
 */
const reviewSeen = (data: unknown, fromMain: ReadonlySet<number>) =>
  Array.isArray(data) &&
  data.some((c: { user?: { login?: unknown }; body?: unknown; issue_url?: unknown } | null) => {
    const pull =
      typeof c?.issue_url === "string" ? /\/issues\/(\d+)$/.exec(c.issue_url)?.[1] : null;
    return (
      c?.user?.login === "github-actions[bot]" &&
      typeof c.body === "string" &&
      REVIEW_DONE.test(c.body) &&
      !(pull && fromMain.has(Number(pull)))
    );
  });

/** AI-1518: the repo's PRs reviewed from the default branch (`ReviewDispatches.pullsReviewed`). */
type ReadPullsReviewed = (repo: string) => Promise<PullsReviewed>;

/** Whether a review was completed: from the control plane's record, else from the PR comments. */
async function reviewedFact(
  host: CodeHost,
  repo: string,
  pullsReviewed: ReadPullsReviewed | undefined,
): Promise<SettingFact<boolean>> {
  try {
    const main = await pullsReviewed?.(repo);
    if (main?.completed) return { kind: "read", value: true };
    return await found200(host, repo, REVIEW_COMMENTS, (data) =>
      reviewSeen(data, main?.pulls ?? new Set()),
    );
  } catch (err) {
    return { kind: "unknown", error: errorText(err) };
  }
}

/** A read that only a 200 answers: these paths always exist, so a 404 says nothing. */
async function found200<T>(
  host: CodeHost,
  repo: string,
  subpath: string,
  decide: (data: unknown) => T,
): Promise<SettingFact<T>> {
  const read = await setting(host, repo, subpath, (status, data) =>
    status === 200 ? { value: decide(data) } : null,
  );
  if (read.kind === "unknown") return read;
  return read.value
    ? { kind: "read", value: read.value.value }
    : { kind: "unknown", error: `${subpath.split("?")[0]} wasn't found` };
}

const rulesetActive = (status: number, data: unknown) =>
  status === 200 &&
  Array.isArray(data) &&
  data.some(
    (r: { name?: unknown; enforcement?: unknown }) =>
      r.name === PROTECT_MAIN_RULESET && r.enforcement === "active",
  );

/**
 * The App's open baseline PR, a registration PR before an update PR (AI-563: either is only
 * merged). The open PR list (at most `OPEN_PR_PAGES` pages) and, for a registration PR, whether
 * its branch has `agent-run.yml` (one file read; only its presence is kept).
 */
async function readBaselinePr(
  host: CodeHost,
  repo: string,
): Promise<SettingFact<BaselinePrFact | null>> {
  try {
    const open = await host.listOpenPullRequests(repo, "baseline/");
    if (open === null) return { kind: "unknown", error: "the GitHub App can't see the repo" };
    const fact = baselinePrFact(open);
    if (fact?.kind !== "registration") return { kind: "read", value: fact };
    // A registration PR from before AI-563 has no workflows on its branch: one more read.
    const branch = open.find((p) => p.number === fact.number)?.branch;
    if (!branch) return { kind: "read", value: fact };
    const workflow = await host.readFile(repo, AGENT_RUN_WORKFLOW, branch);
    return { kind: "read", value: { ...fact, lacksWorkflows: workflow === null } };
  } catch (err) {
    return { kind: "unknown", error: errorText(err) };
  }
}

/** Whether the App's installation accepted `workflows`, and where to accept it (AI-563). */
async function readAppAccess(
  host: CodeHost,
  repo: string,
): Promise<SettingFact<{ workflows: boolean; acceptUrl: string }>> {
  try {
    const access = await host.appAccess(repo);
    return access
      ? { kind: "read", value: access }
      : { kind: "unknown", error: "the GitHub App can't see the repo" };
  } catch (err) {
    return { kind: "unknown", error: errorText(err) };
  }
}

/**
 * What the repo's own workflow files say, each read once: the project's Terraform environments
 * (AI-1483), and which files deploy on push to the default branch (AI-1505), or why they couldn't
 * be read.
 */
async function workflowFacts(
  host: CodeHost,
  repo: { name: string; defaultBranch: string; workflows: string[] | null },
  { deployKind, appId }: { deployKind: DeployKind; appId: number | null },
): Promise<
  Pick<
    Extract<OnboardingRepoFacts, { kind: "read" }>,
    "terraform" | "deployWorkflows" | "ownWorkflows"
  >
> {
  const { name, defaultBranch } = repo;
  let workflows: WorkflowFile[];
  try {
    workflows = await readWorkflows(host, name, defaultBranch, repo.workflows);
  } catch (err) {
    const unknown = { kind: "unknown" as const, error: errorText(err) };
    return { terraform: unknown, deployWorkflows: unknown, ownWorkflows: [] };
  }
  const deploys = deployWorkflows(readWorkflowYaml, workflows, defaultBranch);
  const found = {
    deployWorkflows: deploys,
    ownWorkflows: startedDirectly(readWorkflowYaml, workflows, deploys, defaultBranch),
  };
  try {
    const terraform = await readTerraformFacts(host, { name, workflows }, deployKind, appId);
    return { terraform: { kind: "read", value: terraform }, ...found };
  } catch (err) {
    return { terraform: { kind: "unknown", error: errorText(err) }, ...found };
  }
}

/** Reads what the steps need from the code host: the repo, its folders and three settings. */
export async function readOnboardingRepo(
  host: CodeHost | null,
  repo: string | undefined,
  opts: {
    deployKind: DeployKind;
    appId: number | null;
    pullsReviewed?: ReadPullsReviewed | undefined;
  },
): Promise<OnboardingRepoFacts> {
  if (!repo) return { kind: "no_repo" };
  if (!host) return { kind: "not_installed", repo };
  try {
    const found = await host.getRepo(repo);
    if (!found) return { kind: "not_installed", repo };
    const name = found.fullName;
    const listings = await Promise.all(
      ONBOARDING_DIRS.map((dir) => host.listFiles(name, dir, found.defaultBranch)),
    );
    const env = `environments/${AGENT_ENVIRONMENT}`;
    const at = {
      name,
      defaultBranch: found.defaultBranch,
      workflows: listings[ONBOARDING_DIRS.indexOf(".github/workflows")] ?? null,
    };
    const [ruleset, actionsAllowed, actionsReadOnly, reviewed, environment, secrets, workflows] =
      await Promise.all([
        setting(host, name, "rulesets", rulesetActive),
        // AI-446: the hand steps the App can now read (three more reads, cached with the rest).
        found200(host, name, "actions/permissions", (data) => {
          const d = data as { enabled?: unknown; allowed_actions?: unknown } | null;
          return d?.enabled === true && d.allowed_actions === "all";
        }),
        found200(
          host,
          name,
          "actions/permissions/workflow",
          (data) =>
            (data as { default_workflow_permissions?: unknown } | null)
              ?.default_workflow_permissions === "read",
        ),
        reviewedFact(host, name, opts.pullsReviewed),
        setting(host, name, env, (status, data) => ({
          exists: status === 200,
          custom:
            status === 200 &&
            (data as { deployment_branch_policy?: { custom_branch_policies?: unknown } } | null)
              ?.deployment_branch_policy?.custom_branch_policies === true,
        })),
        // AI-565: the agent token's two secrets, by name (up to two reads).
        secretFacts(host, name),
        workflowFacts(host, at, opts),
      ]);
    // Main only: custom branch rules that are exactly `main`. One more read, only when needed.
    let env2: SettingFact<{ exists: boolean; mainOnly: boolean }> =
      environment.kind === "unknown"
        ? environment
        : { kind: "read", value: { exists: environment.value.exists, mainOnly: false } };
    if (environment.kind === "read" && environment.value.custom) {
      const policies = await setting(host, name, `${env}/deployment-branch-policies`, (s, d) => {
        const list = (d as { branch_policies?: { name?: unknown; type?: unknown }[] } | null)
          ?.branch_policies;
        return (
          s === 200 &&
          Array.isArray(list) &&
          list.length === 1 &&
          list[0]?.name === "main" &&
          (list[0]?.type ?? "branch") === "branch"
        );
      });
      env2 =
        policies.kind === "unknown"
          ? policies
          : { kind: "read", value: { exists: true, mainOnly: policies.value } };
    }
    const files: Record<string, string[] | null> = Object.fromEntries(
      ONBOARDING_DIRS.map((dir, i) => [dir, listings[i] ?? null]),
    );
    // AI-747: the source repo keeps some platform files at their source paths; list those folders
    // only for it and only while a file is missing (up to three more reads).
    const source = isBaselineSource(name);
    if (source && missingBaselineFiles(files).length > 0) {
      const more = await Promise.all(
        SOURCE_DIRS.map((dir) => host.listFiles(name, dir, found.defaultBranch)),
      );
      SOURCE_DIRS.forEach((dir, i) => (files[dir] = more[i] ?? null));
    }
    // The App's baseline PR and its installation's access, only while baseline files are missing
    // (AI-524, AI-563): up to six more reads.
    const [baselinePr, appAccess] =
      missingBaselineFiles(files, source).length > 0
        ? await Promise.all([readBaselinePr(host, name), readAppAccess(host, name)])
        : [null, null];
    return {
      kind: "read",
      repo: name,
      private: found.private,
      defaultBranch: found.defaultBranch,
      files,
      ruleset,
      environment: env2,
      actions:
        actionsAllowed.kind === "unknown"
          ? actionsAllowed
          : actionsReadOnly.kind === "unknown"
            ? actionsReadOnly
            : {
                kind: "read",
                value: { allowed: actionsAllowed.value, readOnly: actionsReadOnly.value },
              },
      reviewed,
      secrets,
      ...workflows,
      baselinePr,
      appAccess,
    };
  } catch (err) {
    const error = errorText(err);
    log("WARNING", "onboarding couldn't read the repo", { repo, error });
    return { kind: "error", repo, error };
  }
}

/** The newest refine task in the project, and an Up-next ticket a refine can start on. */
export async function provingRefine(
  tracker: WorkTracker,
  runs: RunStore,
  projectId: string,
  now: Date,
): Promise<ProvingRefine> {
  const from = new Date(now.getTime() - REFINE_LOOKBACK_MS).toISOString();
  const [active, ended, tickets] = await Promise.all([
    runs.listActive(projectId),
    runs.listEndedBetween(projectId, from, now.toISOString(), REFINE_LOOKBACK_RUNS),
    tracker.listTickets(projectId),
  ]);
  const refine = (r: Run) => r.step === "refine";
  const succeeded = (r: Run) => refine(r) && r.status === "succeeded";
  // One succeeded refine proves the step: a later failed or running one doesn't undo it. A capped
  // window may have cut it off, so the ticket probe runs before an older failure is reported.
  const inWindow = ended.runs.find(succeeded);
  const probe =
    inWindow || ended.complete ? null : await probeTickets(runs, projectId, tickets, refine);
  const proved = inWindow ?? probe?.runs.find(succeeded);
  const latest: Run | undefined =
    proved ?? active.find(refine) ?? ended.runs.find(refine) ?? probe?.runs[0];
  // Capped, no success found and not every ticket's runs read: say so rather than "none" or
  // "failed", since a refine may have passed out of sight. When every ticket was read (AI-430: a
  // new project has few or none), the answer is certain: a refine always runs on a ticket.
  const unseen = !proved && !ended.complete && !active.some(refine) && probe?.complete !== true;
  const keyOf = (id: string | null) => tickets.find((t) => t.id === id)?.key ?? null;
  const candidate = tickets.find(
    (t) => t.stage === "backlog" && !t.archived && t.upNextRank !== null && t.type !== "epic",
  );
  const status: ProvingRefine["status"] = unseen
    ? "unknown"
    : !latest
      ? "none"
      : latest.status === "succeeded"
        ? "succeeded"
        : latest.status === "queued" || latest.status === "running"
          ? "running"
          : "failed";
  return {
    runId: latest?.id ?? null,
    ticketKey: latest ? keyOf(latest.ticketId) : null,
    status,
    url: latest?.links.executorRun ?? null,
    error: latest?.error?.slice(0, ERROR_MAX) ?? null,
    candidate: candidate ? { id: candidate.id, key: candidate.key, title: candidate.title } : null,
  };
}

/**
 * The window read hit its cap (other steps' runs, or other projects' in the store, fill it), so
 * read the tickets' own refine runs instead: tickets that left Backlog first, newest first, at
 * most REFINE_TICKET_PROBES reads, side by side. `complete`: every ticket that can hold a refine
 * was read, so no refine is out of sight.
 */
async function probeTickets(
  runs: RunStore,
  projectId: string,
  tickets: Ticket[],
  refine: (r: Run) => boolean,
): Promise<{ runs: Run[]; complete: boolean }> {
  // Epics too: refine can retype a ticket to an epic after it ran on it.
  const able = [...tickets].sort(
    (a, b) =>
      Number(a.stage === "backlog") - Number(b.stage === "backlog") ||
      (b.upNextAt ?? "").localeCompare(a.upNextAt ?? ""),
  );
  const own = await Promise.all(
    able.slice(0, REFINE_TICKET_PROBES).map((t) => runs.listForTicket(projectId, t.id)),
  );
  const found = own.flat().filter(refine);
  found.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  return { runs: found, complete: able.length <= REFINE_TICKET_PROBES };
}

interface Cached {
  at: number;
  repo: string | undefined;
  facts: OnboardingRepoFacts;
}

/** The project's onboarding, one way for the setup path and MCP `project_setup`. */
export class OnboardingReader {
  private readonly cache = new Map<string, Cached>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly runs: RunStore,
    private readonly codeHost: CodeHost | null,
    /** Where Andy installs the App; null when the App isn't connected. */
    private readonly appInstallUrl: () => Promise<string | null>,
    private readonly now: () => Date = () => new Date(),
    /** Deployment records (AI-109): a succeeded one shows the deploy environments applied. */
    private readonly deployments: DeploymentStore | null = null,
    /**
     * Routing settings (AI-439): the project's own config shows its routing confirmed. A project
     * without one saves global's defaults on this read, once (AI-541).
     */
    private readonly routing: Pick<RoutingSettings, "saveDefaults"> | null = null,
    /** The agent token sync's ledger (AI-565); null when the sync isn't configured. */
    private readonly agentTokens: AgentTokenSyncLedger | null = null,
    /** The App's id (AI-1483): the secrets check on `plan` is this App's rule. */
    private readonly appId: () => Promise<string | null> = () => Promise.resolve(null),
    /** AI-1518: the reviews started from the default branch; null: none are. */
    private readonly mainReviews: Pick<ReviewDispatches, "pullsReviewed"> | null = null,
  ) {}

  async read(projectId: string, opts: { refresh?: boolean } = {}): Promise<Onboarding> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const now = this.now();
    const [repo, appInstallUrl, refine, deployed, routing, agentToken] = await Promise.all([
      this.repoFacts(project, now.getTime(), opts.refresh === true),
      this.appInstallUrl(),
      provingRefine(this.tracker, this.runs, projectId, now),
      this.hasDeployed(project),
      this.routingConfirmed(projectId),
      this.agentToken(project),
    ]);
    return onboarding({
      repoCount: project.repos.length,
      repo: repo.facts,
      appInstallUrl,
      refine,
      buildEnabled: project.buildEnabled,
      autoRefine: project.autoRefine,
      deployKind: project.deployKind,
      deployWorkflow: project.deployWorkflow,
      deployed,
      marks: project.setupMarks,
      routingConfirmed: routing,
      agentToken,
      readAt: new Date(repo.at).toISOString(),
    });
  }

  /**
   * Whether the project has a succeeded deployment to either environment (two reads, only for a
   * project that deploys). A failed read counts as no: the step then waits for Andy's mark.
   */
  private async hasDeployed(project: Project): Promise<boolean> {
    if (project.deployKind === "none" || !this.deployments) return false;
    try {
      const good = await Promise.all(
        (["prod", "dev"] as const).map((env) => this.deployments!.latestGood(project.id, env)),
      );
      return good.some((d) => d !== null);
    } catch (err) {
      log("WARNING", "onboarding deployments read failed", {
        projectId: project.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * Whether the project has its own routing (AI-439): two store reads (its config and global's),
   * never cached. A project created before AI-541 has none: this read saves global's defaults as
   * its own, once, logged in its Changes (automation by default), so the step is done without a
   * click. A failed read or save is `unknown` for that one step, as the code-host reads are: it
   * never fails the whole onboarding read.
   */
  private async routingConfirmed(projectId: string): Promise<SettingFact<boolean> | null> {
    if (!this.routing) return null;
    try {
      await this.routing.saveDefaults(projectId, "backfill");
      return { kind: "read", value: true };
    } catch (err) {
      const error = errorText(err);
      log("WARNING", "onboarding routing read failed", { projectId, error });
      return { kind: "unknown", error: `couldn't read the routing settings: ${error}` };
    }
  }

  /**
   * The control plane's token for the project's repo (AI-565): one ledger read, never the token.
   * A failed read shows as "not checked" for the two token steps only.
   */
  private async agentToken(project: Project): Promise<AgentTokenFact | null> {
    // The baseline source keeps its own secrets (Andy's `token`): the sync never writes there.
    const repo = project.repos[0];
    if (!this.agentTokens || repo?.toLowerCase() === BASELINE_SOURCE.toLowerCase()) return null;
    try {
      return agentTokenFact(await this.agentTokens.get(), repo ?? "");
    } catch (err) {
      log("WARNING", "onboarding agent token read failed", {
        projectId: project.id,
        error: errorText(err),
      });
      return { token: "not_checked", problem: null };
    }
  }

  /** Forgets a project's cached read, e.g. after its repo changed. */
  invalidate(projectId: string): void {
    this.cache.delete(projectId);
  }

  private async repoFacts(project: Project, now: number, refresh: boolean): Promise<Cached> {
    const repo = project.repos[0];
    const hit = this.cache.get(project.id);
    const age = hit ? now - hit.at : Infinity;
    const fresh =
      hit?.repo === repo && age < (refresh ? ONBOARDING_REFRESH_MIN_MS : ONBOARDING_CACHE_MS);
    if (hit && fresh) return hit;
    const appId = Number(await this.appId()) || null;
    // For the Terraform environments: an own workflow's project gets none, as with `none`.
    const { deployKind } = platformFilesSettings(project);
    const { mainReviews } = this;
    const facts = await readOnboardingRepo(this.codeHost, repo, {
      deployKind,
      appId,
      pullsReviewed: mainReviews
        ? (name) => mainReviews.pullsReviewed(project.id, name)
        : undefined,
    });
    const entry = { at: now, repo, facts };
    this.cache.delete(project.id);
    this.cache.set(project.id, entry);
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    return entry;
  }
}

const routes = {
  read: createRoute({
    security: [{ bearer: [] }],
    method: "get",
    path: "/api/projects/{projectId}/onboarding",
    request: {
      params: ProjectParams,
      query: z.object({ refresh: z.enum(["true", "false"]).optional() }),
    },
    responses: {
      200: json(Onboarding, "Every onboarding step with its status"),
      400: json(ErrorBody, "Invalid request"),
      404: json(ErrorBody, "Not found"),
    },
  }),
  mark: createRoute({
    security: [{ bearer: [] }],
    method: "post",
    path: "/api/projects/{projectId}/onboarding/marks",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: MarkStepBody } }, required: true },
    },
    responses: {
      200: json(Onboarding, "The steps after the mark"),
      400: json(ErrorBody, "Invalid request"),
      403: json(ErrorBody, "Owner only"),
      404: json(ErrorBody, "Not found"),
    },
  }),
};

/** Marks a step and answers the steps as they now read: the route's and the tool's one path. */
export async function markStep(
  projects: ProjectService,
  reader: OnboardingReader,
  projectId: string,
  step: MarkableStepKey,
  done: boolean,
  by: { actor: EventActor; email: string },
): Promise<Onboarding> {
  await projects.markSetupStep(projectId, step, done, by);
  return reader.read(projectId);
}

export function registerOnboardingRoutes(
  app: OpenAPIHono<AuthEnv>,
  reader: OnboardingReader,
  projects: ProjectService,
): void {
  app.openapi(routes.read, async (c) => {
    const { refresh } = c.req.valid("query");
    return c.json(
      await reader.read(c.req.valid("param").projectId, { refresh: refresh === "true" }),
      200,
    );
  });
  app.openapi(routes.mark, async (c) => {
    const { step, done } = c.req.valid("json");
    const projectId = c.req.valid("param").projectId;
    return c.json(
      await markStep(projects, reader, projectId, step, done, signedIn(c.get("identity"))),
      200,
    );
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerOnboardingRoutes(app, s.onboarding, s.projects);
