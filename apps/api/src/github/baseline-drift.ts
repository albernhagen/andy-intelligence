import {
  notFound,
  type BaselineUpdateResult,
  type ProjectBaselineStatus,
  type BaselineConfig,
  type BaselineConfigStore,
  type BaselineRepoStatus,
  type CodeHost,
  type EventActor,
  type Project,
  type ProposedPullRequest,
  type SettingsTicketView,
  type UpdateFailureCause,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  autoUpdatePaused,
  baselineBranch,
  baselineOverrides,
  updateBranchName,
  requireCan,
  resolveBaseline,
  type BaselineOverrides,
  type CatchUps,
} from "@andy/domain";
import {
  BASELINE_CLI,
  deployFlags,
  renderFiles,
  type Manifest,
  type Rendered,
} from "../../../../platform/baseline/files.mjs";
import {
  RECORD_PATH,
  pathsToRead,
  planBaselinePr,
  type BaselinePlan,
} from "../../../../platform/baseline/plan.mjs";
import {
  addOpenPr,
  autoUpdateStart,
  configTag,
  driftOf,
  listDeviations,
  missingRequiredChecks,
  parseRecord,
  updateFiles,
  updatePrBody,
  type RenderedAt,
} from "./baseline-update";
import { BASELINE_REF, BASELINE_SOURCE, MAX_SOURCE_READS, MAX_TARGET_READS } from "./registration";
import { limitedError } from "./settings-retry";
import { openSettingsTicket } from "./settings-ticket";
import { UpdateFailures, type UpdateRetryDeps } from "./update-failures";

export { diffUrl, parseRecord } from "./baseline-update";

/**
 * Baseline version and drift per managed repo (AI-496, ADR-0192). Each repo's files are compared
 * with the platform files rendered from the source's manifest at its default branch's tip, by the same
 * plan the registration PR uses (`planBaselinePr`), so a new manifest entry is checked with no
 * code change here. "Open update PR" has the App commit what it may write: missing files, lines
 * and seeds, platform-owned files that differ (overwritten: they are kept identical to the platform files), and
 * the record at the new version, workflows and agent settings included (ADR-0202). The control
 * plane also opens it on its own after the source's default branch moves (`autoUpdate`).
 *
 * AI-585: every read honors the project's platform files configuration (ADR-0217) through `resolveBaseline`:
 * off and keep-local paths are never written or counted as drift (listed as `deviations`), the
 * record mirrors the overrides, and a paused project gets no automatic update PR.
 */

/** Repos read per project per view (ADR-0028); the rest are `skipped`. */
export const MAX_DRIFT_REPOS = 5;
/** How long a repo's drift is reused: page loads and polls inside it cost no code-host reads. */
export const DRIFT_CACHE_MS = 5 * 60_000;
/** "Check again" reads afresh only when the cached read is at least this old. */
export const DRIFT_REFRESH_MIN_MS = 10_000;
/** Rendered baselines kept per instance (one per source commit and deploy settings). */
const RENDER_CACHE_MAX = 10;
/** Repo drift entries kept per instance; the oldest goes first. */
const REPO_CACHE_MAX = 200;
const ERROR_MAX = 300;
/** Any open `baseline/*` PR (an update, or the registration PR) holds a repo's automatic update. */
export const BASELINE_BRANCH_PREFIX = "baseline/";
/**
 * Repos read and proposed per automatic run, across every project (ADR-0191). A repo held by an
 * open platform files PR costs one list call and doesn't count. Each run starts at a position taken
 * from the source commit, so with no stored state every repo is reached within a few merges.
 */
export const MAX_AUTO_UPDATE_REPOS = 5;
/** Repos looked at (open-PR list calls) per automatic run, at most. */
export const MAX_AUTO_UPDATE_CHECKS = 50;
/** An automatic run stops starting repos after this long, inside the webhook's request (ADR-0028). */
export const AUTO_UPDATE_DEADLINE_MS = 20_000;

/** What an automatic run did per repo (ADR-0202). */
export type AutoUpdateOutcome =
  | { repo: string; result: "opened"; number: number; files: number }
  | { repo: string; result: "waiting"; number: number }
  | { repo: string; result: "current" | "over_cap" | "timed_out" | "paused" }
  | { repo: string; result: "failed"; error: string; cause?: UpdateFailureCause };

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "baseline-drift", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);

/** Each enabled project's repos once, the source repo left out. */
function autoTargets(projects: Project[]): { project: Project; repo: string }[] {
  const targets: { project: Project; repo: string }[] = [];
  const seen = new Set<string>([BASELINE_SOURCE.toLowerCase()]);
  for (const project of projects) {
    if (!project.enabled) continue;
    for (const repo of project.repos) {
      if (seen.has(repo.toLowerCase())) continue;
      seen.add(repo.toLowerCase());
      targets.push({ project, repo });
    }
  }
  return targets;
}

/** AI-1059: a repo's failed automatic update, with the cause that decides its one retry. */
const failedOutcome = (repo: string, err: unknown): AutoUpdateOutcome => ({
  repo,
  result: "failed",
  error: errorText(err),
  cause: limitedError(err) ? "rate_limit" : "other",
});

interface RepoRead {
  at: number;
  /** Source tip, repo tip and deploy settings: an unchanged key reuses the plan. */
  key: string;
  status: BaselineRepoStatus;
  plan: BaselinePlan | null;
  rendered: Rendered | null;
  /** The project's platform files configuration this read honored (AI-585). */
  overrides: BaselineOverrides | null;
}

type UpdateOpened = (repo: string, sha: string, recorded: string | null) => Promise<unknown>;

/** An update PR a new one replaces (AI-633), at the head commit it was judged at. */
interface Replaced {
  number: number;
  head: string;
}

/** The project's baseline drift, one way for the settings page and MCP `baseline_status`. */
export class BaselineDriftService {
  private readonly rendered = new Map<string, RenderedAt>();
  private readonly repos = new Map<string, RepoRead>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date = () => new Date(),
    /** AI-522: platform catch-ups, listed with the drift; null: none listed. */
    private readonly catchUps: Pick<CatchUps, "read"> | null = null,
    /** AI-585: the projects' baseline configs (ADR-0217); null: every project follows in full. */
    private readonly configs: Pick<BaselineConfigStore, "get"> | null = null,
    /** AI-694: after an update PR at `sha` opens (`SettingsRollout.beforeUpdateMerge`, never throws). */
    private readonly onUpdateOpened: UpdateOpened | null = null,
    /** AI-1059: one retry of a failed automatic update; null: shown, never retried. */
    updateRetry: UpdateRetryDeps | null = null,
  ) {
    this.failures = new UpdateFailures(updateRetry, now);
  }

  /** AI-1059: the last failed automatic update per repo, this instance only. */
  private readonly failures: UpdateFailures;

  /** The project's baseline config; null when it has none. A failed read throws. */
  private async configOf(projectId: string): Promise<BaselineConfig | null> {
    return this.configs ? this.configs.get(projectId) : null;
  }

  /** The project's catch-ups; a failure is a one-line note, never a failed page. */
  private async catchUpsOf(
    projectId: string,
  ): Promise<Pick<ProjectBaselineStatus, "catchUps" | "catchUpError">> {
    if (!this.catchUps) return { catchUps: [], catchUpError: null };
    try {
      return { catchUps: await this.catchUps.read(projectId), catchUpError: null };
    } catch (err) {
      const error = errorText(err);
      log("WARNING", "catch-ups read failed", { projectId, error });
      return { catchUps: [], catchUpError: error };
    }
  }

  async read(projectId: string, opts: { refresh?: boolean } = {}): Promise<ProjectBaselineStatus> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const cli = `${BASELINE_CLI} files <repo> --ref <sha>${deployFlags(project)}`;
    if (!this.codeHost)
      return {
        connected: false,
        repos: [],
        cli,
        catchUps: [],
        catchUpError: null,
        settingsTicket: null,
      };
    const sourceSha = await this.sourceSha();
    const catchUps = this.catchUpsOf(projectId);
    const settingsTicket = this.settingsTicketOf(projectId);
    // Without the config the drift would count kept files: each repo shows the error instead.
    let config: BaselineConfig | null = null;
    let configError: string | null = null;
    try {
      config = await this.configOf(projectId);
    } catch (err) {
      configError = `couldn't read the project's platform files settings: ${errorText(err)}`;
      log("WARNING", "platform files config read failed", { projectId, error: configError });
    }
    const repos = await Promise.all(
      project.repos.map(async (repo, i): Promise<BaselineRepoStatus> => {
        if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase())
          return { repo, state: "source", error: null };
        if (i >= MAX_DRIFT_REPOS)
          return {
            repo,
            state: "skipped",
            error: `only the first ${MAX_DRIFT_REPOS} repos are checked`,
          };
        if (configError) return { repo, state: "error", error: configError.slice(0, ERROR_MAX) };
        return (await this.repoRead(project, repo, sourceSha, config, opts.refresh === true))
          .status;
      }),
    );
    // AI-1059: a failed automatic update's cause, for the rollout row.
    const withFailures = repos.map((r) => this.failures.withFailure(r, sourceSha));
    const [listed, ticket] = await Promise.all([catchUps, settingsTicket]);
    return { connected: true, repos: withFailures, cli, ...listed, settingsTicket: ticket };
  }

  /**
   * AI-1408: the project's open "settings not applied" Needs-you ticket and the repos it names,
   * so the page shows it first with Apply settings. Read on every view (one ticket list, this
   * project's own); a failed read is logged and shows no ticket, never a failed page.
   */
  private async settingsTicketOf(projectId: string): Promise<SettingsTicketView | null> {
    try {
      return await openSettingsTicket(this.tracker, projectId);
    } catch (err) {
      log("WARNING", "settings ticket read failed", { projectId, error: errorText(err) });
      return null;
    }
  }

  /**
   * Opens the App's update PR for one of the project's repos, read afresh. Owner only. Refused
   * when the App has nothing to write, or when this version's update branch already exists.
   */
  async openUpdate(
    projectId: string,
    repoName: string,
    actor: EventActor,
  ): Promise<BaselineUpdateResult> {
    requireCan(actor, "update_baseline", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const repo = project.repos.find((r) => r.toLowerCase() === repoName.toLowerCase());
    if (!repo)
      throw new DomainError("invalid_repo", `${repoName} is not one of this project's repos`);
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase())
      throw new DomainError("invalid_repo", "the platform source repo keeps its own files");
    if (!this.codeHost) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    const sha = await this.sourceSha();
    return this.propose(project, repo, sha, "button", await this.configOf(project.id));
  }

  /**
   * ADR-0202: after the source's default branch moves, opens an update PR for each registered
   * repo that differs from the platform files and has no `baseline/*` PR open that holds it (its
   * registration PR, or an update PR with someone else's commits). An older App-only update PR
   * is replaced: the new one opens, then the old one is closed (AI-633). Capped (`MAX_AUTO_UPDATE_REPOS` repos read a run, starting at a position from the source commit, one at a
   * time, `AUTO_UPDATE_DEADLINE_MS`); contents come only from the source's
   * default branch. Never throws: each repo's outcome is logged and returned.
   */
  async autoUpdate(): Promise<AutoUpdateOutcome[]> {
    if (!this.codeHost) return [];
    return this.runAuto(await this.tracker.listProjects(), 1);
  }

  /**
   * AI-1059: the one retry of a project's automatic update, queued after a repo's update failed
   * for a cause that clears on its own. The same run over this project's repos only; a repo that
   * fails again shows the failure in its rollout row and queues no other retry. Never throws.
   */
  async retryUpdate(projectId: string): Promise<AutoUpdateOutcome[]> {
    if (!this.codeHost) return [];
    // A throw would fail the watchdog call, and Cloud Tasks would redeliver it: more than one retry.
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project) return [];
      // A repo this instance saw fail for a cause that doesn't clear on its own isn't retried.
      const repos = project.repos.filter((r) => this.failures.retriable(r));
      return await this.runAuto([{ ...project, repos }], 2);
    } catch (err) {
      log("ERROR", "baseline auto update retry failed", { projectId, error: errorText(err) });
      return [];
    }
  }

  private async runAuto(projects: Project[], attempt: 1 | 2): Promise<AutoUpdateOutcome[]> {
    const started = this.now().getTime();
    const targets = autoTargets(projects);
    if (targets.length === 0) return [];
    let sha: string;
    try {
      sha = await this.sourceSha();
    } catch (err) {
      log("WARNING", "baseline auto update: source unreadable", { error: errorText(err) });
      const failed = targets.map(({ repo }) => failedOutcome(repo, err));
      // No source commit read: the failures are kept against the last one the rollout row shows.
      await this.failures.record(targets, failed, this.lastSourceSha ?? "", attempt);
      return failed;
    }
    const outcomes: AutoUpdateOutcome[] = [];
    // No stored cursor (instances scale to zero): each source commit picks its own start.
    const start = autoUpdateStart(sha, targets.length);
    const order = [...targets.slice(start), ...targets.slice(0, start)];
    let proposed = 0;
    const after: Promise<unknown>[] = [];
    for (const [i, { project, repo }] of order.entries()) {
      if (proposed >= MAX_AUTO_UPDATE_REPOS || i >= MAX_AUTO_UPDATE_CHECKS) {
        outcomes.push({ repo, result: "over_cap" });
        continue;
      }
      if (this.now().getTime() - started >= AUTO_UPDATE_DEADLINE_MS) {
        outcomes.push({ repo, result: "timed_out" });
        continue;
      }
      // AI-585: a paused project waits until its pause date (manual updates still open).
      let config: BaselineConfig | null;
      try {
        config = await this.configOf(project.id);
      } catch (err) {
        outcomes.push(failedOutcome(repo, err));
        continue;
      }
      if (autoUpdatePaused(config, this.now())) {
        outcomes.push({ repo, result: "paused" });
        continue;
      }
      const held = await this.heldByOpenPr(repo, sha);
      if (held) {
        outcomes.push(held);
        continue;
      }
      proposed++;
      const red = await this.failures.redMain(repo);
      outcomes.push(red ?? (await this.autoUpdateRepo(project, repo, sha, config, after)));
    }
    await Promise.allSettled(after);
    await this.failures.record(order, outcomes, sha, attempt);
    log("INFO", "baseline auto update", { sha, attempt, outcomes });
    return outcomes;
  }

  /**
   * An open `baseline/*` PR in `repo` that holds it (the registration PR, or an update PR someone
   * else pushed to), or a failed list; null when free. AI-633: an update PR holding only the App's
   * own commit doesn't hold the repo: the next update replaces it (`propose` closes it), unless it
   * is already at source commit `sha` (a redelivered webhook): that one still holds.
   */
  private async heldByOpenPr(repo: string, sha: string): Promise<AutoUpdateOutcome | null> {
    try {
      const open = await this.host().listOpenPullRequests(repo, BASELINE_BRANCH_PREFIX);
      if (open === null) return { repo, result: "failed", error: "the App isn't installed" };
      for (const pr of open) {
        const current = baselineBranch(pr.branch)?.sha7 === sha.slice(0, 7);
        if (current || !(await this.replaceable(repo, pr)))
          return { repo, result: "waiting", number: pr.number };
      }
      return null;
    } catch (err) {
      return failedOutcome(repo, err);
    }
  }

  /**
   * AI-633: an open update PR (`baseline/update-*`) whose commits are all by one bot, the App that
   * opened it, so a newer update loses nothing by replacing it: its head commit; null keeps it (a
   * registration PR, a listing cut short, or any other author's commit, such as a pushed fix).
   */
  private async replaceable(repo: string, pr: ProposedPullRequest): Promise<string | null> {
    if (baselineBranch(pr.branch)?.kind !== "update") return null;
    const commits = await this.host().listPullRequestCommits(repo, pr.number);
    const first = commits.items[0]?.author;
    if (!commits.complete || !first?.endsWith("[bot]")) return null;
    if (!commits.items.every((c) => c.author === first)) return null;
    // Its head: closing is refused if the branch moved since (the code host re-checks the App).
    return commits.items.at(-1)?.sha ?? null;
  }

  /** The open update PRs in `repo` a new update replaces (AI-633); a failed read replaces none. */
  private async replaceableOpen(repo: string, branch: string): Promise<Replaced[]> {
    try {
      const open = (await this.host().listOpenPullRequests(repo, BASELINE_BRANCH_PREFIX)) ?? [];
      const found: Replaced[] = [];
      for (const pr of open) {
        if (pr.branch === branch) continue;
        const head = await this.replaceable(repo, pr);
        if (head) found.push({ number: pr.number, head });
      }
      return found;
    } catch (err) {
      log("WARNING", "baseline update: open PRs unreadable", { repo, error: errorText(err) });
      return [];
    }
  }

  /** Closes each replaced update PR, naming the new one; best effort (AI-633). */
  private async closeReplaced(
    repo: string,
    replaced: Replaced[],
    pr: { number: number; url: string },
    sha: string,
  ): Promise<void> {
    for (const old of replaced) {
      const comment = [
        `Superseded by #${pr.number}: the platform files moved to \`${sha.slice(0, 7)}\`, and that PR brings this repo to it (AI-633).`,
        "",
        "Closed by the andy-intelligence App; its branch is deleted.",
      ].join("\n");
      try {
        const closed = await this.host().closeProposal(repo, old.number, old.head, comment);
        log("INFO", "baseline update pr superseded", {
          repo,
          old: old.number,
          by: pr.number,
          closed,
        });
      } catch (err) {
        log("WARNING", "baseline update: closing superseded pr failed", {
          repo,
          old: old.number,
          by: pr.number,
          error: errorText(err),
        });
      }
    }
  }

  private async autoUpdateRepo(
    project: Project,
    repo: string,
    sha: string,
    config: BaselineConfig | null,
    after: Promise<unknown>[],
  ): Promise<AutoUpdateOutcome> {
    try {
      const pr = await this.propose(project, repo, sha, "auto", config, after);
      return { repo, result: "opened", number: pr.number, files: pr.files.length };
    } catch (err) {
      // Nothing to write, or this version's branch is already there (its PR closed): no PR.
      if (err instanceof DomainError && err.code === "not_acceptable")
        return { repo, result: "current" };
      log("WARNING", "baseline auto update failed", {
        projectId: project.id,
        repo,
        error: errorText(err),
      });
      return failedOutcome(repo, err);
    }
  }

  /** Reads `repo` afresh and opens its update PR at `sha`. Refused when there is nothing to write. */
  private async propose(
    project: Project,
    repo: string,
    sha: string,
    via: "button" | "auto",
    config: BaselineConfig | null,
    after?: Promise<unknown>[],
  ): Promise<BaselineUpdateResult> {
    const read = await this.repoRead(project, repo, sha, config, true, true);
    if (read.status.state !== "read" || !read.plan || !read.rendered) {
      const error = read.status.state === "read" ? null : read.status.error;
      throw new DomainError("code_host_unavailable", `couldn't read ${repo}: ${error ?? "?"}`);
    }
    const files = updateFiles(read.plan, read.rendered, {
      source: BASELINE_SOURCE,
      sha,
      ref: BASELINE_REF,
      date: this.now().toISOString().slice(0, 10),
      deployKind: project.deployKind,
      overrides: read.overrides,
    });
    const left = read.status.drift.filter((d) => d.fixer === "cli").map((d) => d.path);
    if (files.length === 0) {
      throw new DomainError(
        "not_acceptable",
        left.length
          ? `nothing the App may write in ${repo}: the rest is for the CLI`
          : `${repo} already matches the platform files`,
      );
    }
    // AI-585: an update that writes overrides gets a branch per config, so a config change at
    // the same baseline commit isn't refused as "branch exists".
    const branch = updateBranchName(sha, configTag(read.plan, read.overrides));
    const title = `Platform files update ${BASELINE_REF} (${sha.slice(0, 7)})`;
    // AI-633: the App-only update PRs this one replaces, read before it opens.
    const replaced = await this.replaceableOpen(repo, branch);
    let pr;
    try {
      pr = await this.host().proposeFiles(repo, {
        branch,
        files,
        message: title,
        title,
        body: await updatePrBody(this.host(), { ...read.status, repo, sha, files, project, via }),
      });
    } catch (err) {
      // Only the branch-exists answer ("Reference already exists", 422); any other error is
      // thrown as it is. The branch may hold an open PR, or one closed without deleting it.
      const e = err as { status?: number; message?: string };
      if (/already exists/i.test(e.message ?? "")) {
        throw new DomainError(
          "not_acceptable",
          `branch ${branch} already exists in ${repo}: open its PR, or delete the branch if that PR was closed, then try again`,
        );
      }
      throw err;
    }
    if (!pr) throw new DomainError("code_host_unavailable", `the App isn't installed on ${repo}`);
    await this.closeReplaced(repo, replaced, pr, sha);
    // An automatic run collects these and waits on them side by side, once (adversarial review).
    const opened = this.onUpdateOpened?.(repo, sha, read.status.record?.version ?? null);
    await (opened && after ? after.push(opened) : opened);
    this.repos.delete(repo.toLowerCase());
    log("INFO", "baseline update pr opened", {
      projectId: project.id,
      repo,
      via,
      pr: pr.number,
      files: files.length,
      left: left.length,
    });
    return { repo, url: pr.url, number: pr.number, files: files.map((f) => f.path), left };
  }

  /** The code host; callers check it is connected first. */
  private host(): CodeHost {
    if (!this.codeHost) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    return this.codeHost;
  }

  private async sourceSha(): Promise<string> {
    const sha = await this.host().branchSha(BASELINE_SOURCE, BASELINE_REF);
    if (!sha)
      throw new DomainError(
        "code_host_unavailable",
        `can't read ${BASELINE_SOURCE}@${BASELINE_REF}: is the App installed there?`,
      );
    this.lastSourceSha = sha;
    return sha;
  }

  /** AI-1059: the source commit this instance last read; a failed source read is shown against it. */
  private lastSourceSha: string | null = null;

  private async repoRead(
    project: Project,
    repo: string,
    sourceSha: string,
    config: BaselineConfig | null,
    refresh: boolean,
    force = false,
  ): Promise<RepoRead> {
    const now = this.now().getTime();
    const cacheKey = repo.toLowerCase();
    const hit = this.repos.get(cacheKey);
    const age = hit ? now - hit.at : Infinity;
    // A config change (its updatedAt) reads afresh, like a deploy setting change.
    const settings = `${project.deployKind}:${project.environments}:${config?.updatedAt ?? "-"}`;
    if (
      hit &&
      !force &&
      hit.key.startsWith(`${sourceSha}:`) &&
      hit.key.endsWith(`:${settings}`) &&
      age < (refresh ? DRIFT_REFRESH_MIN_MS : DRIFT_CACHE_MS)
    )
      return hit;
    let entry: RepoRead;
    try {
      entry = await this.readRepo(project, repo, sourceSha, config, settings, now, hit);
      await addOpenPr(this.host(), entry.status);
    } catch (err) {
      const error = errorText(err);
      log("WARNING", "baseline drift read failed", { projectId: project.id, repo, error });
      entry = {
        at: now,
        key: "",
        status: { repo, state: "error", error },
        plan: null,
        rendered: null,
        overrides: null,
      };
    }
    this.repos.delete(cacheKey);
    this.repos.set(cacheKey, entry);
    if (this.repos.size > REPO_CACHE_MAX) {
      const oldest = this.repos.keys().next().value;
      if (oldest !== undefined) this.repos.delete(oldest);
    }
    return entry;
  }

  private async readRepo(
    project: Project,
    repo: string,
    sourceSha: string,
    config: BaselineConfig | null,
    settings: string,
    now: number,
    hit: RepoRead | undefined,
  ): Promise<RepoRead> {
    const host = this.host();
    const target = await host.getRepo(repo);
    if (!target) throw new Error(`the App isn't installed on ${repo}`);
    const tip = await host.branchSha(target.fullName, target.defaultBranch);
    if (!tip) throw new Error(`${target.fullName} has no ${target.defaultBranch} yet`);
    const key = `${sourceSha}:${tip}:${settings}`;
    // Neither side moved: the plan still holds (two reads instead of one per file).
    if (hit && hit.key === key && hit.plan) {
      const status = hit.status.state === "read" ? { ...hit.status, readAt: iso(now) } : hit.status;
      return { ...hit, at: now, status };
    }
    const at = await this.render(project, sourceSha);
    const { rendered } = at;
    const resolved = resolveBaseline(at.manifest, config);
    const overrides = baselineOverrides(resolved, config);
    const paths = [...new Set(pathsToRead(rendered))];
    if (paths.length > MAX_TARGET_READS)
      throw new Error(`the platform files read more than ${MAX_TARGET_READS} files in the repo`);
    const got = await Promise.all(paths.map((p) => host.readFile(target.fullName, p, tip)));
    const have = new Map(paths.map((p, i) => [p, got[i] ?? null]));
    const plan = planBaselinePr(rendered, have, {
      source: BASELINE_SOURCE,
      sha: sourceSha,
      ref: BASELINE_REF,
      date: iso(now).slice(0, 10),
      deployKind: project.deployKind,
      environments: project.environments,
      // ADR-0202: the update PR writes workflows and agent settings too.
      holdWorkflows: false,
      // AI-585: off and keep-local paths are the project's: never written, never drift.
      skip: resolved.notDrift,
      overrides,
    });
    const record = parseRecord(have.get(RECORD_PATH) ?? null);
    const drift = driftOf(plan, rendered);
    const status: BaselineRepoStatus = {
      repo: target.fullName,
      state: "read",
      record,
      latest: sourceSha,
      upToDate: drift.length === 0,
      behind: record !== null && record.version !== sourceSha,
      drift,
      missingChecks: missingRequiredChecks(resolved.addedChecks, have),
      deviations: await listDeviations(
        (from, ref) => host.readFile(BASELINE_SOURCE, from, ref),
        project,
        at,
        resolved,
        config,
        sourceSha,
      ),
      appFixable: drift.filter((d) => d.fixer === "app").length,
      readAt: iso(now),
    };
    return { at: now, key, status, plan, rendered, overrides };
  }

  /** The baseline at `sha` for the project's deploy settings; source files are read once per commit. */
  private async render(project: Project, sha: string): Promise<RenderedAt> {
    const key = `${sha}:${project.deployKind}:${project.environments}`;
    const hit = this.rendered.get(key);
    if (hit) return hit;
    const read = async (path: string) => {
      const text = await this.host().readFile(BASELINE_SOURCE, path, sha);
      if (text === null) throw new Error(`${BASELINE_SOURCE}@${sha.slice(0, 7)} has no ${path}`);
      return text;
    };
    const manifest = JSON.parse(await read("platform/baseline/manifest.json")) as Manifest;
    const froms = [
      ...new Set(
        [...manifest.managed, ...manifest.lines, ...manifest.seed, ...manifest.starter].map(
          (f) => f.from,
        ),
      ),
    ];
    if (froms.length + 1 > MAX_SOURCE_READS)
      throw new Error(`the platform files name more than ${MAX_SOURCE_READS} source files`);
    const texts = await Promise.all(froms.map(read));
    const byFrom = new Map(froms.map((f, i) => [f, texts[i]]));
    // Every source read either answered or threw above; a missing one is a bug, never an empty file.
    const text = (from: string): string => {
      const t = byFrom.get(from);
      if (t === undefined) throw new Error(`no source text for ${from}`);
      return t;
    };
    const rendered = renderFiles(manifest, text, {
      sha,
      ref: BASELINE_REF,
      deployKind: project.deployKind,
      environments: project.environments,
    });
    const at: RenderedAt = { rendered, manifest, texts: byFrom as Map<string, string> };
    this.rendered.set(key, at);
    if (this.rendered.size > RENDER_CACHE_MAX) {
      const oldest = this.rendered.keys().next().value;
      if (oldest !== undefined) this.rendered.delete(oldest);
    }
    return at;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
