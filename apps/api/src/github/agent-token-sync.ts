import {
  AGENT_TOKEN_ENVIRONMENTS,
  AGENT_TOKEN_SECRET_PATHS,
  environmentPath,
  type AgentTokenEnvironment,
  type AgentTokenRepoSync,
  type AgentTokenSource,
  type AgentTokenStored,
  type AgentTokenSyncLedger,
  type AgentTokenVersion,
  type CodeHost,
  type WorkTracker,
} from "@andy/contracts";
import {
  agentTokenDecision,
  jobsReadingTheTokenBare,
  nextSyncState,
  REPO_SECRET_REMOVAL_ENVIRONMENTS,
  repoSecretRemoval,
  recordFor,
  syncOrder,
  syncRecord,
  type AgentTokenDecision,
  type RepoSecretPresence,
  type SecretPresence,
  type WriteOutcome,
} from "@andy/domain";
import type { Hono } from "hono";
import type { AuthEnv } from "../auth";
import type { RouteModule } from "../services";
import { invokerTokenVerifier, type InvokerTokenVerifier } from "../watchdog";
import { ConnectedCodeHost } from "./connection";
import { RunGateSweep } from "./run-gate-sweep";
import { rolloutRepos } from "./settings-rollout";
import { openReviewRun, sweepReviews } from "./webhook-reviews";

/**
 * Agent token sync (AI-565, ADR-0212). Every 30 minutes Cloud Scheduler calls
 * `AGENT_TOKEN_SYNC_PATH`; the job writes the Claude token the control plane holds to each
 * managed repo's `CLAUDE_CODE_OAUTH_TOKEN` secret and to each token environment it has (`agent`,
 * `review`, `preview-check`; AI-1268), when the repo has never had this version, a write failed,
 * or a secret went missing (`agentTokenDecision`). The same call runs the missed secrets check
 * sweep (AI-1276, `run-gate-sweep.ts`) beside it.
 *
 * The token is read only when some repo needs it, held in one local variable, sealed by the code
 * host before it leaves, and never logged, returned or stored: the ledger keeps version numbers.
 * Repos: every project's, but the baseline source (Andy's own repo keeps its own secrets).
 */

export const AGENT_TOKEN_SYNC_PATH = "/jobs/agent-token-sync";
/** Verified calls per instance per hour: the scheduler calls twice an hour (ADR-0028). */
export const AGENT_TOKEN_SYNC_CALLS_PER_HOUR = 6;
/** A run stops starting repos after this long, inside the scheduler's 120 s deadline. */
export const AGENT_TOKEN_SYNC_DEADLINE_MS = 60_000;
/** Repos worked on side by side. */
const CONCURRENCY = 5;
const DETAIL_MAX = 200;
/** AI-1274: how often one repo's repo-secret removal is checked (its reads are many). */
export const REMOVAL_CHECK_MS = 24 * 60 * 60 * 1000;
const WORKFLOWS = ".github/workflows";
/** Workflow files read per check at most (ADR-0028); a repo with more keeps its repo secret. */
const REPO_SECRET_WORKFLOWS_MAX = 40;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "agent-token-sync", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, DETAIL_MAX);

/** One secret's presence from a metadata read: names only, never a value. */
async function presenceOf(
  host: Pick<CodeHost, "readRepoSetting">,
  repo: string,
  subpath: string,
): Promise<SecretPresence> {
  try {
    const read = await host.readRepoSetting(repo, subpath);
    if (!read) return "unknown";
    return read.status === 200 ? "present" : read.status === 404 ? "missing" : "unknown";
  } catch {
    return "unknown";
  }
}

/** What the repo shows: the repo secret, and each token environment it has with its secret. */
export interface TokenPresence extends RepoSecretPresence {
  /** The token environments the repo has (AI-1268): `agent`, `review`, `preview-check`. */
  environments: AgentTokenEnvironment[];
}

/**
 * Whether the repo and each token environment it has hold the secret (1 read, plus up to 2 per
 * environment). `environment` sums them up for the decision: `no_environment` when the repo has
 * none, else `unknown` when a read failed, `missing` when one lacks the secret, else `present`.
 */
export async function readSecretPresence(
  host: Pick<CodeHost, "readRepoSetting">,
  repo: string,
): Promise<TokenPresence> {
  const [repoSecret, ...envs] = await Promise.all([
    presenceOf(host, repo, AGENT_TOKEN_SECRET_PATHS.repo),
    ...AGENT_TOKEN_ENVIRONMENTS.map(async (env) => {
      const itself = await presenceOf(host, repo, environmentPath(env));
      if (itself !== "present") return { env, presence: itself === "missing" ? null : itself };
      return { env, presence: await presenceOf(host, repo, AGENT_TOKEN_SECRET_PATHS[env]) };
    }),
  ]);
  const had = envs.filter((e) => e.presence !== null);
  const environments = had.filter((e) => e.presence !== "unknown").map((e) => e.env);
  const environment: SecretPresence =
    had.length === 0
      ? "no_environment"
      : had.some((e) => e.presence === "unknown")
        ? "unknown"
        : had.some((e) => e.presence === "missing")
          ? "missing"
          : "present";
  return { repo: repoSecret, environment, environments };
}

export type RepoSyncResult = {
  repo: string;
  decision: AgentTokenDecision | { action: "skip"; reason: "deadline" };
  record: AgentTokenRepoSync | null;
};

export interface AgentTokenSyncReport {
  token: AgentTokenStored;
  version: AgentTokenVersion | null;
  results: RepoSyncResult[];
}

export interface AgentTokenSyncDeps {
  codeHost: Pick<
    CodeHost,
    | "readRepoSetting"
    | "writeAgentToken"
    | "deleteAgentToken"
    | "getRepo"
    | "listFiles"
    | "readFile"
  >;
  /** AI-1274: the control plane's App id, which both environments' rule must name. */
  appId?: () => Promise<string | null>;
  tracker: Pick<WorkTracker, "listProjects">;
  source: AgentTokenSource;
  ledger: AgentTokenSyncLedger;
  now?: () => Date;
  deadlineMs?: number;
}

export class AgentTokenSync {
  private readonly now: () => Date;
  constructor(private readonly deps: AgentTokenSyncDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** One run over every managed repo. Throws only when the ledger or project list can't be read. */
  async run(): Promise<AgentTokenSyncReport> {
    const started = this.now();
    const [previous, projects] = await Promise.all([
      this.deps.ledger.get(),
      this.deps.tracker.listProjects(),
    ]);
    const repos = rolloutRepos(projects);

    let version: AgentTokenVersion | null;
    try {
      version = await this.deps.source.latestVersion();
    } catch (err) {
      log("ERROR", "agent token unreadable", { error: errorText(err) });
      return this.finish(previous, "unreadable", null, [], repos);
    }
    if (version === null) return this.finish(previous, "not_stored", null, [], repos);

    // Read once, only if a repo needs it; shared by the repos of this run.
    const read: { token: Promise<string | null> | null } = { token: null };
    const value = () => (read.token ??= this.deps.source.read(version));
    const deadline = started.getTime() + (this.deps.deadlineMs ?? AGENT_TOKEN_SYNC_DEADLINE_MS);

    const queue = syncOrder(repos, previous);
    const results: RepoSyncResult[] = [];
    const worker = async () => {
      for (let repo = queue.shift(); repo !== undefined; repo = queue.shift()) {
        if (this.now().getTime() >= deadline) {
          results.push({ repo, decision: { action: "skip", reason: "deadline" }, record: null });
          continue;
        }
        results.push(await this.syncRepo(repo, version, recordFor(previous, repo), value));
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));

    let stored: AgentTokenStored = "stored";
    if (read.token !== null && (await read.token.catch(() => null)) === null) stored = "unreadable";
    const records = results.flatMap((r) => (r.record ? [r.record] : []));
    const checked = results.flatMap((r) => (r.decision.reason === "deadline" ? [] : [r.repo]));
    return this.finish(previous, stored, version, records, repos, results, checked);
  }

  private async syncRepo(
    repo: string,
    version: AgentTokenVersion,
    record: AgentTokenRepoSync | undefined,
    value: () => Promise<string | null>,
  ): Promise<RepoSyncResult> {
    const presence = await readSecretPresence(this.deps.codeHost, repo);
    const decision = agentTokenDecision(version, record, presence, this.now());
    if (decision.action === "skip") {
      const removed = record && (await this.maybeRemoveRepoSecret(repo, version, record, presence));
      return { repo, decision, record: removed ?? null };
    }
    let secret: string | null;
    try {
      secret = await value();
    } catch {
      secret = null;
    }
    if (!secret) return { repo, decision: { action: "skip", reason: "waiting" }, record: null };
    const write = async (target: "repo" | AgentTokenEnvironment): Promise<WriteOutcome> => {
      try {
        return (
          (await this.deps.codeHost.writeAgentToken(repo, target, secret)) ?? {
            result: "error",
            message: "the GitHub App can't see the repo",
          }
        );
      } catch (err) {
        return { result: "error", message: errorText(err) };
      }
    };
    // AI-1274: a repo whose secret the sync removed gets only its environments written, unless
    // none is left (`restore_repo`): then the repo secret comes back and removal starts over.
    const keepRemoved = record?.repoRemoved === true && decision.reason !== "restore_repo";
    const repoOutcome = keepRemoved ? null : await write("repo");
    // Every environment the repo has; the record keeps the first that didn't take the token.
    const envOutcomes: WriteOutcome[] = [];
    for (const env of presence.environments) envOutcomes.push(await write(env));
    const envOutcome =
      envOutcomes.find((o) => o.result !== "written" && o.result !== "no_environment") ??
      envOutcomes[0] ??
      null;
    return {
      repo,
      decision,
      record: syncRecord(
        repo,
        version,
        { repo: repoOutcome, environment: envOutcome },
        this.now(),
        keepRemoved,
      ),
    };
  }

  /**
   * AI-1274 (ADR-0611): deletes the repo-level token once `repoSecretRemoval` allows it, checked
   * at most daily per repo. Returns the updated record, or null when nothing was checked.
   */
  private async maybeRemoveRepoSecret(
    repo: string,
    version: AgentTokenVersion,
    record: AgentTokenRepoSync,
    presence: TokenPresence,
  ): Promise<AgentTokenRepoSync | null> {
    if (record.repoRemoved || presence.repo !== "present" || !record.written) return null;
    const last = Date.parse(record.removalCheckedAt ?? "");
    if (!Number.isNaN(last) && this.now().getTime() - last < REMOVAL_CHECK_MS) return null;
    const appId = await this.ownAppId();
    if (appId === null) return null;
    const checked = { ...record, removalCheckedAt: this.now().toISOString() };
    const [agent, review] = await Promise.all(
      REPO_SECRET_REMOVAL_ENVIRONMENTS.map((env) => this.listsApp(repo, env, appId)),
    );
    const bareJobs = await this.bareJobs(repo);
    const verdict = repoSecretRemoval(version, record, {
      presence,
      ruled: { agent: agent ?? null, review: review ?? null },
      bareJobs,
    });
    if (!verdict.remove) {
      log("INFO", "repo token kept", { repo, reason: verdict.reason });
      return checked;
    }
    return (await this.deleteRepoSecret(repo)) ? { ...checked, repoRemoved: true } : checked;
  }

  /** The App id as a number, or null when unknown. */
  private async ownAppId(): Promise<number | null> {
    const raw = await this.deps.appId?.().catch(() => null);
    const id = Number(raw ?? NaN);
    return Number.isInteger(id) && id >= 1 ? id : null;
  }

  /** Deletes the repo-level token; true when it is gone. */
  private async deleteRepoSecret(repo: string): Promise<boolean> {
    try {
      const out = await this.deps.codeHost.deleteAgentToken(repo);
      if (out?.result === "deleted" || out?.result === "absent") {
        log("INFO", "repo token removed", { repo });
        return true;
      }
      log("WARNING", "repo token not removed", { repo, status: out?.result ?? "not installed" });
    } catch (err) {
      log("WARNING", "repo token not removed", { repo, error: errorText(err) });
    }
    return false;
  }

  /** Whether the environment's protection rules list the App; null when unread. */
  private async listsApp(repo: string, env: string, appId: number): Promise<boolean | null> {
    try {
      const read = await this.deps.codeHost.readRepoSetting(
        repo,
        `environments/${env}/deployment_protection_rules`,
      );
      if (read?.status !== 200) return null;
      const rules =
        (read.data as { custom_deployment_protection_rules?: { app?: { id?: number } }[] } | null)
          ?.custom_deployment_protection_rules ?? [];
      return rules.some((r) => r.app?.id === appId);
    } catch {
      return null;
    }
  }

  /** Jobs on the default branch that read the token bare, `file: job`; null when unread. */
  private async bareJobs(repo: string): Promise<string[] | null> {
    try {
      const found = await this.deps.codeHost.getRepo(repo);
      if (!found) return null;
      const ref = found.defaultBranch;
      const files = (await this.deps.codeHost.listFiles(repo, WORKFLOWS, ref))?.filter((f) =>
        /\.ya?ml$/.test(f),
      );
      if (!files || files.length > REPO_SECRET_WORKFLOWS_MAX) return null;
      const texts = await Promise.all(
        files.map((f) => this.deps.codeHost.readFile(repo, `${WORKFLOWS}/${f}`, ref)),
      );
      if (texts.some((t) => t === null)) return null;
      return files.flatMap((f, i) =>
        jobsReadingTheTokenBare(texts[i] ?? "").map((job) => `${f}: ${job}`),
      );
    } catch {
      return null;
    }
  }

  private async finish(
    previous: Parameters<typeof nextSyncState>[0],
    token: AgentTokenStored,
    version: AgentTokenVersion | null,
    records: AgentTokenRepoSync[],
    repos: string[],
    results: RepoSyncResult[] = [],
    checked: string[] = [],
  ): Promise<AgentTokenSyncReport> {
    await this.deps.ledger.put(
      nextSyncState(previous, token, version, records, repos, this.now(), checked),
    );
    log(token === "stored" ? "INFO" : "WARNING", "agent token sync done", {
      token,
      version,
      results: results.map((r) => ({
        repo: r.repo,
        result:
          r.record === null || r.decision.action === "skip"
            ? r.record?.repoRemoved
              ? "repo_token_removed"
              : r.decision.reason
            : r.record.written
              ? "written"
              : (r.record.problem ?? "failed"),
      })),
    });
    return { token, version, results };
  }
}

export interface AgentTokenSyncRouteDeps {
  job: Pick<AgentTokenSync, "run">;
  /** AI-1276: the missed secrets check sweep, run beside the sync on the same scheduled call. */
  sweep?: Pick<RunGateSweep, "run">;
  /** AI-1433: restarts every project's lost reviews, AI-1520: and catches up open PRs; same call. */
  reviews?: (() => Promise<unknown>) | null;
  verify: InvokerTokenVerifier;
  now?: () => Date;
}

/** The scheduler's route: OIDC-verified, capped per hour, one run per instance at a time. */
export function registerAgentTokenSync(app: Hono<AuthEnv>, deps: AgentTokenSyncRouteDeps): void {
  const now = deps.now ?? (() => new Date());
  let hour = "";
  let calls = 0;
  let running = false;
  app.post(AGENT_TOKEN_SYNC_PATH, async (c) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      await deps.verify(match[1]);
    } catch {
      log("WARNING", "agent token sync token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    const thisHour = now().toISOString().slice(0, 13);
    if (thisHour !== hour) {
      hour = thisHour;
      calls = 0;
    }
    if (calls >= AGENT_TOKEN_SYNC_CALLS_PER_HOUR) return c.json({ error: "rate limited" }, 429);
    calls += 1;
    if (running) return c.json({ outcome: "busy" as const }, 200);
    running = true;
    // AI-1276: its own failures are logged and counted; it never fails the sync.
    const swept = deps.sweep?.run().catch((err: unknown) => {
      log("ERROR", "secrets check sweep failed", { error: errorText(err) });
      return null;
    });
    const reviewed = deps.reviews?.().catch((err: unknown) => {
      log("ERROR", "lost review sweep failed", { error: errorText(err) });
    });
    try {
      const report = await deps.job.run();
      const runGates = (await swept) ?? null;
      await reviewed;
      // Counts only: repo names and outcomes are in the log, the token nowhere.
      const wrote = report.results.filter((r) => r.decision.action === "write");
      const written = wrote.filter((r) => r.record?.written).length;
      const failed = wrote.filter((r) => r.record && !r.record.written).length;
      return c.json(
        { token: report.token, version: report.version, written, failed, runGates },
        200,
      );
    } catch (err) {
      log("ERROR", "agent token sync failed", { error: errorText(err) });
      await swept;
      await reviewed;
      return c.json({ error: "agent token copy failed" }, 500);
    } finally {
      running = false;
    }
  });
}

/**
 * Listed in `public-routes.ts`: Cloud Scheduler presents a Google OIDC token for the scheduler's
 * service account (audience = PUBLIC_URL). Absent unless `agentTokenSync` and GitHub are set up.
 */
export const publicRoutes: RouteModule = (app, s) => {
  const cfg = s.deps.agentTokenSync;
  if (!cfg || !s.connection) return;
  const reviews = s.reviewDispatches;
  registerAgentTokenSync(app, {
    job: new AgentTokenSync({
      codeHost: new ConnectedCodeHost(s.connection),
      appId: async () => (await s.connection?.get())?.appId ?? null,
      tracker: s.deps.tracker,
      source: cfg.source,
      ledger: cfg.ledger,
      now: s.now,
    }),
    sweep: new RunGateSweep({
      codeHost: new ConnectedCodeHost(s.connection),
      tracker: s.deps.tracker,
      openReviewRun: openReviewRun(s.reviewDispatches, s.deps.tracker),
      now: s.now,
    }),
    reviews: reviews ? () => sweepReviews(reviews, s.deps.tracker) : null,
    verify: cfg.verifyInvokerToken ?? invokerTokenVerifier(cfg.publicUrl, cfg.invokerEmail),
    now: s.now,
  });
};
