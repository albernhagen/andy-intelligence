import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  BaselineUpdateResult,
  OpenBaselineUpdate,
  ProjectBaselineStatus,
  notFound,
  type BaselineDrift,
  type BaselineRecord,
  type BaselineRepoStatus,
  type CodeHost,
  type EventActor,
  type Project,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError, requireCan, withReleaseNote, type CatchUps } from "@andy/domain";
import {
  BASELINE_CLI,
  baselineRecord,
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
import { actorOf, type AuthEnv } from "../auth";
import type { RouteModule } from "../services";
import { BASELINE_REF, BASELINE_SOURCE, MAX_SOURCE_READS, MAX_TARGET_READS } from "./registration";

/**
 * Baseline version and drift per managed repo (AI-496, ADR-0192). Each repo's files are compared
 * with the baseline rendered from the source's manifest at its default branch's tip, by the same
 * plan the registration PR uses (`planBaselinePr`), so a new manifest entry is checked with no
 * code change here. "Open update PR" has the App commit what it may write: missing files, lines
 * and seeds, managed files that differ (overwritten: they are kept identical to the baseline), and
 * the record at the new version, workflows and agent settings included (ADR-0202). The control
 * plane also opens it on its own after the source's default branch moves (`autoUpdate`).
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
/** Update PR branches: `baseline/update-<sha7>`. One open per repo at a time (ADR-0202). */
export const UPDATE_BRANCH_PREFIX = "baseline/update-";
/** Any open `baseline/*` PR (an update, or the registration PR) holds a repo's automatic update. */
export const BASELINE_BRANCH_PREFIX = "baseline/";
/**
 * Repos read and proposed per automatic run, across every project (ADR-0191). A repo held by an
 * open baseline PR costs one list call and doesn't count. Each run starts at a position taken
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
  | { repo: string; result: "current" | "over_cap" | "timed_out" }
  | { repo: string; result: "failed"; error: string };

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "baseline-drift", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);

/** What `.andy/baseline.json` says, or null when it is missing; unreadable JSON reads as nulls. */
export function parseRecord(text: string | null): BaselineRecord | null {
  if (text === null) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object") parsed = value as Record<string, unknown>;
  } catch {
    // Reported as nulls: the plan lists the record as differing.
  }
  const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 100) : null);
  return {
    version: str(parsed?.version),
    updated: str(parsed?.updated),
    deployKind: str(parsed?.deployKind),
  };
}

/**
 * The drift a baseline plan shows. Applied entries are missing paths (the App adds them),
 * differing managed files are `differs` (the App overwrites them in an update PR), held ones are
 * the CLI's. A record that only names an older commit is not drift (`behind` says so); a missing
 * record or one with another deploy kind is.
 */
export function driftOf(plan: BaselinePlan, rendered: Rendered): BaselineDrift[] {
  const lines = new Set(rendered.lines.map((f) => f.path));
  const seeds = new Set(rendered.seed.map((f) => f.path));
  const drift: BaselineDrift[] = [];
  for (const e of plan.held) {
    drift.push({
      path: e.path,
      kind: e.note === "missing" ? "missing" : "differs",
      note: e.note === "missing" ? "missing" : "differs from the baseline",
      fixer: "cli",
    });
  }
  for (const e of plan.applied) {
    if (e.path === RECORD_PATH) {
      drift.push({ path: e.path, kind: "record", note: "no baseline record", fixer: "app" });
    } else if (lines.has(e.path)) {
      drift.push({ path: e.path, kind: "lines", note: "missing baseline lines", fixer: "app" });
    } else if (seeds.has(e.path)) {
      drift.push({ path: e.path, kind: "seed", note: "seed file not added", fixer: "app" });
    } else {
      drift.push({ path: e.path, kind: "missing", note: "missing", fixer: "app" });
    }
  }
  for (const e of plan.differs) {
    if (e.path === RECORD_PATH) {
      // "records another baseline" is `behind`, not drift; another deploy kind is.
      if (/deploy kind/.test(e.note)) {
        drift.push({
          path: e.path,
          kind: "record",
          note: "records another deploy kind",
          fixer: "app",
        });
      }
      continue;
    }
    drift.push({ path: e.path, kind: "differs", note: "differs from the baseline", fixer: "app" });
  }
  return drift.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The files an update PR commits: what the plan adds (missing files, lines, seeds), the managed
 * files that differ at the baseline's content, and the record at the new version. Never a held
 * path: the plan keeps those out, and `BaselineProposal` refuses them again.
 */
export function updateFiles(
  plan: BaselinePlan,
  rendered: Rendered,
  record: { source: string; sha: string; ref: string; date: string; deployKind: string },
): { path: string; content: string }[] {
  const files = new Map<string, string>();
  for (const f of plan.files) if (f.path !== RECORD_PATH) files.set(f.path, f.content);
  const managed = new Map(rendered.managed.map((f) => [f.path, f.content]));
  for (const e of plan.differs) {
    const content = managed.get(e.path);
    if (e.path !== RECORD_PATH && content !== undefined) files.set(e.path, content);
  }
  // A missing record, or one naming another deploy kind, is drift the App fixes on its own.
  const recordDrift =
    plan.applied.some((e) => e.path === RECORD_PATH) ||
    plan.differs.some((e) => e.path === RECORD_PATH && /deploy kind/.test(e.note));
  if (files.size === 0 && !recordDrift) return [];
  files.set(
    RECORD_PATH,
    baselineRecord({ ...record, deployKind: record.deployKind as Project["deployKind"] }),
  );
  return [...files].map(([path, content]) => ({ path, content }));
}

interface RepoRead {
  at: number;
  /** Source tip, repo tip and deploy settings: an unchanged key reuses the plan. */
  key: string;
  status: BaselineRepoStatus;
  plan: BaselinePlan | null;
  rendered: Rendered | null;
}

/** The project's baseline drift, one way for the settings page and MCP `baseline_status`. */
export class BaselineDriftService {
  private readonly rendered = new Map<string, Rendered>();
  private readonly repos = new Map<string, RepoRead>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date = () => new Date(),
    /** AI-522: platform catch-ups, listed with the drift; null: none listed. */
    private readonly catchUps: Pick<CatchUps, "read"> | null = null,
  ) {}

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
    if (!this.codeHost) {
      return { connected: false, repos: [], cli, catchUps: [], catchUpError: null };
    }
    const sourceSha = await this.sourceSha();
    const catchUps = this.catchUpsOf(projectId);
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
        return (await this.repoRead(project, repo, sourceSha, opts.refresh === true)).status;
      }),
    );
    return { connected: true, repos, cli, ...(await catchUps) };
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
      throw new DomainError("invalid_repo", "the baseline source keeps its own files");
    if (!this.codeHost) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    return this.propose(project, repo, await this.sourceSha(), "button");
  }

  /**
   * ADR-0202: after the source's default branch moves, opens an update PR for each registered
   * repo that differs from the baseline and has no `baseline/*` PR open (an update or its
   * registration PR). Capped (`MAX_AUTO_UPDATE_REPOS` repos read a run, starting at a position from the source commit, one at a
   * time, `AUTO_UPDATE_DEADLINE_MS`); contents come only from the source's
   * default branch. Never throws: each repo's outcome is logged and returned.
   */
  async autoUpdate(): Promise<AutoUpdateOutcome[]> {
    if (!this.codeHost) return [];
    const started = this.now().getTime();
    const targets: { project: Project; repo: string }[] = [];
    const seen = new Set<string>([BASELINE_SOURCE.toLowerCase()]);
    for (const project of await this.tracker.listProjects()) {
      if (!project.enabled) continue;
      for (const repo of project.repos) {
        if (seen.has(repo.toLowerCase())) continue;
        seen.add(repo.toLowerCase());
        targets.push({ project, repo });
      }
    }
    if (targets.length === 0) return [];
    let sha: string;
    try {
      sha = await this.sourceSha();
    } catch (err) {
      const error = errorText(err);
      log("WARNING", "baseline auto update: source unreadable", { error });
      return targets.map(({ repo }) => ({ repo, result: "failed", error }));
    }
    const outcomes: AutoUpdateOutcome[] = [];
    // No stored cursor (instances scale to zero): each source commit picks its own start.
    const start = autoUpdateStart(sha, targets.length);
    const order = [...targets.slice(start), ...targets.slice(0, start)];
    let proposed = 0;
    for (const [i, { project, repo }] of order.entries()) {
      if (proposed >= MAX_AUTO_UPDATE_REPOS || i >= MAX_AUTO_UPDATE_CHECKS) {
        outcomes.push({ repo, result: "over_cap" });
        continue;
      }
      if (this.now().getTime() - started >= AUTO_UPDATE_DEADLINE_MS) {
        outcomes.push({ repo, result: "timed_out" });
        continue;
      }
      const held = await this.heldByOpenPr(repo);
      if (held) {
        outcomes.push(held);
        continue;
      }
      proposed++;
      outcomes.push(await this.autoUpdateRepo(project, repo, sha));
    }
    log("INFO", "baseline auto update", { sha, outcomes });
    return outcomes;
  }

  /** An open `baseline/*` PR in `repo` (update or registration), or a failed list; null when free. */
  private async heldByOpenPr(repo: string): Promise<AutoUpdateOutcome | null> {
    try {
      const open = await this.host().listOpenPullRequests(repo, BASELINE_BRANCH_PREFIX);
      if (open === null) return { repo, result: "failed", error: "the App isn't installed" };
      const waiting = open[0];
      return waiting ? { repo, result: "waiting", number: waiting.number } : null;
    } catch (err) {
      return { repo, result: "failed", error: errorText(err) };
    }
  }

  private async autoUpdateRepo(
    project: Project,
    repo: string,
    sha: string,
  ): Promise<AutoUpdateOutcome> {
    try {
      const pr = await this.propose(project, repo, sha, "auto");
      return { repo, result: "opened", number: pr.number, files: pr.files.length };
    } catch (err) {
      // Nothing to write, or this version's branch is already there (its PR closed): no PR.
      if (err instanceof DomainError && err.code === "not_acceptable")
        return { repo, result: "current" };
      const error = errorText(err);
      log("WARNING", "baseline auto update failed", { projectId: project.id, repo, error });
      return { repo, result: "failed", error };
    }
  }

  /** Reads `repo` afresh and opens its update PR at `sha`. Refused when there is nothing to write. */
  private async propose(
    project: Project,
    repo: string,
    sha: string,
    via: "button" | "auto",
  ): Promise<BaselineUpdateResult> {
    const read = await this.repoRead(project, repo, sha, true, true);
    if (read.status.state !== "read" || !read.plan || !read.rendered) {
      const error = read.status.state === "read" ? null : read.status.error;
      throw new DomainError(
        "code_host_unavailable",
        `couldn't read ${repo}: ${error ?? "unknown"}`,
      );
    }
    const files = updateFiles(read.plan, read.rendered, {
      source: BASELINE_SOURCE,
      sha,
      ref: BASELINE_REF,
      date: this.now().toISOString().slice(0, 10),
      deployKind: project.deployKind,
    });
    const left = read.status.drift.filter((d) => d.fixer === "cli").map((d) => d.path);
    if (files.length === 0) {
      throw new DomainError(
        "not_acceptable",
        left.length
          ? `nothing the App may write in ${repo}: the rest is for the CLI`
          : `${repo} already matches the baseline`,
      );
    }
    const branch = `${UPDATE_BRANCH_PREFIX}${sha.slice(0, 7)}`;
    const title = `Project baseline update ${BASELINE_REF} (${sha.slice(0, 7)})`;
    let pr;
    try {
      pr = await this.host().proposeFiles(repo, {
        branch,
        files,
        message: title,
        title,
        body: updateBody(repo, sha, files, read.status.drift, project, via),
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
    return sha;
  }

  private async repoRead(
    project: Project,
    repo: string,
    sourceSha: string,
    refresh: boolean,
    force = false,
  ): Promise<RepoRead> {
    const now = this.now().getTime();
    const cacheKey = repo.toLowerCase();
    const hit = this.repos.get(cacheKey);
    const age = hit ? now - hit.at : Infinity;
    const settings = `${project.deployKind}:${project.environments}`;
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
      entry = await this.readRepo(project, repo, sourceSha, settings, now, hit);
    } catch (err) {
      const error = errorText(err);
      log("WARNING", "baseline drift read failed", { projectId: project.id, repo, error });
      entry = {
        at: now,
        key: "",
        status: { repo, state: "error", error },
        plan: null,
        rendered: null,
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
    const rendered = await this.render(project, sourceSha);
    const paths = [...new Set(pathsToRead(rendered))];
    if (paths.length > MAX_TARGET_READS)
      throw new Error(`the baseline reads more than ${MAX_TARGET_READS} files in the repo`);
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
      appFixable: drift.filter((d) => d.fixer === "app").length,
      readAt: iso(now),
    };
    return { at: now, key, status, plan, rendered };
  }

  /** The baseline at `sha` for the project's deploy settings; source files are read once per commit. */
  private async render(project: Project, sha: string): Promise<Rendered> {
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
      throw new Error(`the baseline names more than ${MAX_SOURCE_READS} source files`);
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
    this.rendered.set(key, rendered);
    if (this.rendered.size > RENDER_CACHE_MAX) {
      const oldest = this.rendered.keys().next().value;
      if (oldest !== undefined) this.rendered.delete(oldest);
    }
    return rendered;
  }
}

/** Where an automatic run starts among `count` repos: from the source commit, so runs differ. */
export function autoUpdateStart(sha: string, count: number): number {
  const n = Number.parseInt(sha.slice(0, 8), 16);
  return count > 0 && Number.isFinite(n) ? n % count : 0;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The update PR's description: what it writes, and the one command for what it can't. */
export function updateBody(
  repo: string,
  sha: string,
  files: { path: string }[],
  drift: BaselineDrift[],
  project: Pick<Project, "deployKind" | "environments">,
  via: "button" | "auto" = "button",
): string {
  const note = new Map(drift.map((d) => [d.path, d.note]));
  const left = drift.filter((d) => d.fixer === "cli");
  const parts = [
    withReleaseNote(
      {
        whatChanged: `This repo moves to the andy-intelligence project baseline at ${sha.slice(0, 7)}: shared checks, workflows and agent settings.`,
        howItWorks:
          "The App overwrote managed files that differ from the baseline and added missing ones; seed files are only added, never changed.",
      },
      "## Project baseline update",
    ),
    `From \`${BASELINE_SOURCE}\` at \`${sha.slice(0, 7)}\` (\`${BASELINE_REF}\`), opened by the andy-intelligence App ${via === "auto" ? "on its own after the baseline changed (ADR-0202)" : "from the project's settings (AI-496)"}. Managed files, workflows included, are overwritten with the baseline's; seed files are only added, never changed. Workflow changes are a kept path: Andy merges.`,
    `### Written (${files.length})`,
    files
      .map(
        (f) =>
          `- \`${f.path}\`: ${f.path === RECORD_PATH ? "records this version" : (note.get(f.path) ?? "updated")}`,
      )
      .join("\n"),
  ];
  if (left.length > 0) {
    parts.push(
      `### Left for you (${left.length})`,
      "The App can't write these. With your `gh` login, this opens a PR with every baseline file at this version:",
      "```bash",
      `${BASELINE_CLI} files ${repo} --ref ${sha}${deployFlags(project)}`,
      "```",
      left.map((d) => `- \`${d.path}\`: ${d.note}`).join("\n"),
    );
  }
  return `${parts.join("\n\n")}\n`;
}

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const routes = {
  read: createRoute({
    security: [{ bearer: [] }],
    method: "get",
    path: "/api/projects/{projectId}/baseline",
    request: {
      params: ProjectParams,
      query: z.object({ refresh: z.enum(["true", "false"]).optional() }),
    },
    responses: {
      200: json(ProjectBaselineStatus, "Each repo's baseline version and drift"),
      400: json(ErrorBody, "Invalid request"),
      404: json(ErrorBody, "Not found"),
      503: json(ErrorBody, "GitHub couldn't be read"),
    },
  }),
  update: createRoute({
    security: [{ bearer: [] }],
    method: "post",
    path: "/api/projects/{projectId}/baseline/update",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: OpenBaselineUpdate } }, required: true },
    },
    responses: {
      200: json(BaselineUpdateResult, "The update PR"),
      400: json(ErrorBody, "Invalid request"),
      403: json(ErrorBody, "Owner only"),
      404: json(ErrorBody, "Not found"),
      409: json(ErrorBody, "Nothing to write, or an update for this version is open"),
      422: json(ErrorBody, "Not one of the project's repos"),
      503: json(ErrorBody, "GitHub couldn't be read"),
    },
  }),
};

export function registerBaselineDriftRoutes(
  app: OpenAPIHono<AuthEnv>,
  service: BaselineDriftService,
): void {
  app.openapi(routes.read, async (c) =>
    c.json(
      await service.read(c.req.valid("param").projectId, {
        refresh: c.req.valid("query").refresh === "true",
      }),
      200,
    ),
  );
  app.openapi(routes.update, async (c) =>
    c.json(
      await service.openUpdate(
        c.req.valid("param").projectId,
        c.req.valid("json").repo,
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerBaselineDriftRoutes(app, s.baselineDrift);
