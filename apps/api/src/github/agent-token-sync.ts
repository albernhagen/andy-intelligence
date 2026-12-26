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
  nextSyncState,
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
import { rolloutRepos } from "./settings-rollout";

/**
 * Agent token sync (AI-565, ADR-0212). Every 30 minutes Cloud Scheduler calls
 * `AGENT_TOKEN_SYNC_PATH`; the job writes the Claude token the control plane holds to each
 * managed repo's `CLAUDE_CODE_OAUTH_TOKEN` secret and to each token environment it has (`agent`,
 * `review`, `preview-check`; AI-1268), when the repo has never had this version, a write failed,
 * or a secret went missing (`agentTokenDecision`).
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
  codeHost: Pick<CodeHost, "readRepoSetting" | "writeAgentToken">;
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
    if (decision.action === "skip") return { repo, decision, record: null };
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
    const repoOutcome = await write("repo");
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
      record: syncRecord(repo, version, { repo: repoOutcome, environment: envOutcome }, this.now()),
    };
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
          r.record === null
            ? r.decision.reason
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
    try {
      const report = await deps.job.run();
      // Counts only: repo names and outcomes are in the log, the token nowhere.
      const written = report.results.filter((r) => r.record?.written).length;
      const failed = report.results.filter((r) => r.record && !r.record.written).length;
      return c.json({ token: report.token, version: report.version, written, failed }, 200);
    } catch (err) {
      log("ERROR", "agent token sync failed", { error: errorText(err) });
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
  registerAgentTokenSync(app, {
    job: new AgentTokenSync({
      codeHost: new ConnectedCodeHost(s.connection),
      tracker: s.deps.tracker,
      source: cfg.source,
      ledger: cfg.ledger,
      now: s.now,
    }),
    verify: cfg.verifyInvokerToken ?? invokerTokenVerifier(cfg.publicUrl, cfg.invokerEmail),
    now: s.now,
  });
};
