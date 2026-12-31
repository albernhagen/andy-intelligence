import type { CodeHost, WorkTracker } from "@andy/contracts";
import { GATED_ENVIRONMENTS, type OpenReviewRun } from "@andy/domain";
import { answerRunGate } from "./run-gate";

/**
 * AI-1276: answers secrets checks whose `deployment_protection_rule` delivery the control plane
 * missed (a deploy or an outage), which would otherwise leave the job waiting until GitHub's
 * 30-day timeout. Each pass runs with the agent token sync's scheduled call (every 30 minutes):
 * it lists each project repo's waiting runs, and answers each gated environment of a run that has
 * waited more than `RUN_GATE_SWEEP_AFTER_MS` with the webhook's own rule (`answerRunGate`).
 * Nothing is stored; an answer GitHub already has is refused by GitHub and posts nothing.
 */

/** A run younger than this is left to its webhook delivery. */
export const RUN_GATE_SWEEP_AFTER_MS = 10 * 60 * 1000;
/** Repos read per pass at most (ADR-0028); past it, the next pass starts where this one stopped. */
export const RUN_GATE_SWEEP_REPOS_MAX = 25;
/**
 * Waiting runs listed per repo at most: one full page (GitHub's most), newest first, so runs
 * waiting on other environments (a deploy's reviewers, say) don't hide an older secrets check.
 */
export const RUN_GATE_SWEEP_RUNS_PER_REPO = 100;
/** Runs judged per pass at most; each judgement reads the run, its repo, its PRs and a compare. */
export const RUN_GATE_SWEEP_RUNS_MAX = 20;
/** Waiting runs whose environments are read per pass at most (one read each). */
export const RUN_GATE_SWEEP_READS_MAX = 100;
/** Runs remembered as unanswerable here; past it, the memory starts over. */
export const RUN_GATE_SWEEP_SKIP_MAX = 2000;
/**
 * A remembered run is read again after this long, so a run whose `waitingSince` didn't change
 * when a later job started waiting on a gated environment is still answered.
 */
export const RUN_GATE_SWEEP_SKIP_TTL_MS = 2 * 60 * 60 * 1000;
/** A pass stops starting reads after this long, inside the scheduler's 120 s deadline. */
export const RUN_GATE_SWEEP_DEADLINE_MS = 50_000;

export interface RunGateSweepReport {
  repos: number;
  /** Runs old enough to answer whose environments were read. */
  read: number;
  /** Runs waiting on a gated environment that were judged. */
  runs: number;
  approved: number;
  refused: number;
  /** Judged, but GitHub took no answer (already answered, or not waiting on the App). */
  notPosted: number;
  failed: number;
  /** The pass hit a cap or its deadline, so some repos or runs wait for the next one. */
  capped: boolean;
}

export interface RunGateSweepDeps {
  codeHost: CodeHost;
  tracker: Pick<WorkTracker, "listProjects">;
  /** AI-1433: whether a run belongs to an open review; absent: no such run gets the token. */
  openReviewRun?: OpenReviewRun | undefined;
  now?: () => Date;
  deadlineMs?: number;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "run-gate-sweep", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** Every project's repos, once each (case-insensitive), sorted by name. */
function projectRepos(projects: { repos: string[] }[]): string[] {
  const seen = new Map<string, string>();
  for (const p of projects) for (const r of p.repos) seen.set(r.toLowerCase(), r);
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

export class RunGateSweep {
  private readonly now: () => Date;
  /** Where the next pass starts when the last one hit the repo cap; kept only in memory. */
  private cursor = 0;
  /**
   * Runs this sweep can't answer (waiting only on other environments, or a PR run listed with no
   * PR), keyed by repo, run and `waitingSince`, with when they were remembered, so later passes
   * skip them without a read. A run is read again when its `waitingSince` changes or after
   * `RUN_GATE_SWEEP_SKIP_TTL_MS`. Kept only in memory.
   */
  private readonly otherWaits = new Map<string, number>();

  constructor(private readonly deps: RunGateSweepDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** One pass. Throws only when the project list can't be read. */
  async run(): Promise<RunGateSweepReport> {
    const started = this.now().getTime();
    const deadline = started + (this.deps.deadlineMs ?? RUN_GATE_SWEEP_DEADLINE_MS);
    const cutoff = started - RUN_GATE_SWEEP_AFTER_MS;
    const all = projectRepos(await this.deps.tracker.listProjects());
    const start = all.length > 0 ? this.cursor % all.length : 0;
    const repos = [...all.slice(start), ...all.slice(0, start)].slice(0, RUN_GATE_SWEEP_REPOS_MAX);
    const report: RunGateSweepReport = {
      repos: 0,
      read: 0,
      runs: 0,
      approved: 0,
      refused: 0,
      notPosted: 0,
      failed: 0,
      capped: all.length > repos.length,
    };
    const host = this.deps.codeHost;
    let read = 0;
    const full = () =>
      this.now().getTime() >= deadline ||
      report.runs >= RUN_GATE_SWEEP_RUNS_MAX ||
      report.read >= RUN_GATE_SWEEP_READS_MAX;
    for (const repo of repos) {
      if (full()) {
        report.capped = true;
        break;
      }
      read += 1;
      report.repos += 1;
      let waiting;
      try {
        waiting = await host.listWaitingRuns(repo, RUN_GATE_SWEEP_RUNS_PER_REPO);
      } catch (err) {
        log("WARNING", "waiting runs unreadable", { repo, error: errorText(err) });
        report.failed += 1;
        continue;
      }
      for (const run of waiting ?? []) {
        if (Date.parse(run.waitingSince) > cutoff) continue;
        const key = `${repo.toLowerCase()}#${run.id}@${run.waitingSince}`;
        const remembered = this.otherWaits.get(key);
        if (remembered !== undefined && started - remembered < RUN_GATE_SWEEP_SKIP_TTL_MS) continue;
        this.otherWaits.delete(key);
        if (full()) {
          report.capped = true;
          break;
        }
        await this.answerRun(repo, run.id, run.prNumbers, key, report);
      }
    }
    // The next pass starts after the last repo this one read, so a long list is covered in turns.
    this.cursor = all.length > 0 ? (start + read) % all.length : 0;
    log("INFO", "secrets check sweep done", { ...report });
    return report;
  }

  private async answerRun(
    repo: string,
    runId: string,
    prNumbers: number[],
    key: string,
    report: RunGateSweepReport,
  ): Promise<void> {
    report.read += 1;
    let environments: string[] | null;
    try {
      environments = await this.deps.codeHost.listRunGateEnvironments(repo, runId);
    } catch (err) {
      log("WARNING", "waiting run's environments unreadable", {
        repo,
        runId,
        error: errorText(err),
      });
      report.failed += 1;
      return;
    }
    // Only gated environments: any other one isn't the App's to answer here.
    const gated = (environments ?? []).filter((e) => GATED_ENVIRONMENTS.includes(e));
    if (gated.length === 0) {
      if (environments) this.remember(key);
      return;
    }
    if (prNumbers.length === 0) {
      const trigger = await this.runTrigger(repo, runId);
      if (trigger !== "push") {
        // A PR run the host listed with no PR (a fork PR, or one closed or merged): judging it
        // would refuse it for good, so the webhook redelivery (runbook github-app.md) answers it
        // instead. It doesn't count against the run cap; a readable one is remembered.
        log("WARNING", "waiting PR run lists no PR; left for a redelivery", { repo, runId });
        if (trigger === "pull_request") this.remember(key);
        report.notPosted += 1;
        return;
      }
    }
    report.runs += 1;
    for (const environment of gated) {
      const fields: Record<string, unknown> = { repo, runId, environment };
      try {
        const { decision, answered } = await answerRunGate(
          this.deps.codeHost,
          { repo, runId, environment, prNumbers },
          fields,
          this.deps.openReviewRun,
        );
        if (!answered) report.notPosted += 1;
        else if (decision.approved) report.approved += 1;
        else report.refused += 1;
        log(
          "INFO",
          answered ? "missed secrets check answered" : "missed secrets check not posted",
          fields,
        );
      } catch (err) {
        log("WARNING", "missed secrets check answer failed", { ...fields, error: errorText(err) });
        report.failed += 1;
      }
    }
  }

  private remember(key: string): void {
    if (this.otherWaits.size >= RUN_GATE_SWEEP_SKIP_MAX) this.otherWaits.clear();
    this.otherWaits.set(key, this.now().getTime());
  }

  /** Whether a pull request event started the run; `unknown` when the run can't be read. */
  private async runTrigger(
    repo: string,
    runId: string,
  ): Promise<"pull_request" | "push" | "unknown"> {
    try {
      const run = await this.deps.codeHost.getWorkflowRun(repo, runId);
      if (!run) return "unknown";
      return run.trigger.startsWith("pull_request") ? "pull_request" : "push";
    } catch {
      return "unknown";
    }
  }
}
