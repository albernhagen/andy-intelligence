import type { CodeHost, WorkTracker } from "@andy/contracts";
import { GATED_ENVIRONMENTS } from "@andy/domain";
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
/** Waiting runs listed per repo at most (one page, newest first). */
export const RUN_GATE_SWEEP_RUNS_PER_REPO = 10;
/** Runs judged per pass at most; each judgement reads the run, its repo, its PRs and a compare. */
export const RUN_GATE_SWEEP_RUNS_MAX = 20;
/** A pass stops starting reads after this long, inside the scheduler's 120 s deadline. */
export const RUN_GATE_SWEEP_DEADLINE_MS = 50_000;

export interface RunGateSweepReport {
  repos: number;
  /** Runs old enough to answer whose environments were read. */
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
      runs: 0,
      approved: 0,
      refused: 0,
      notPosted: 0,
      failed: 0,
      capped: all.length > repos.length,
    };
    const host = this.deps.codeHost;
    let read = 0;
    for (const repo of repos) {
      if (this.now().getTime() >= deadline || report.runs >= RUN_GATE_SWEEP_RUNS_MAX) {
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
        if (this.now().getTime() >= deadline || report.runs >= RUN_GATE_SWEEP_RUNS_MAX) {
          report.capped = true;
          break;
        }
        report.runs += 1;
        await this.answerRun(repo, run.id, run.prNumbers, report);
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
    report: RunGateSweepReport,
  ): Promise<void> {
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
    for (const environment of (environments ?? []).filter((e) => GATED_ENVIRONMENTS.includes(e))) {
      const fields: Record<string, unknown> = { repo, runId, environment };
      try {
        const { decision, answered } = await answerRunGate(
          this.deps.codeHost,
          { repo, runId, environment, prNumbers },
          fields,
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
}
