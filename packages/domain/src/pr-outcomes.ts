import type { CheckRun, CodeHost, PrOutcomeStore, Project } from "@andy/contracts";
import { REVIEW_CHECKS } from "./gate";

/**
 * What each pull request's checks did before it merged (AI-626, ADR-0229), for every PR of a
 * project's repos, whoever opened it (a build agent, a Claude thread, Andy). Fed by the webhook:
 * a failed check marks its PRs, and a merge into the default branch of a PR linked to a ticket
 * marks it merged and its day dirty, so the dashboards count it.
 */

/** PRs one failed check marks (ADR-0028): a check names its PRs, nearly always one. */
export const MAX_PRS_PER_CHECK = 3;

/**
 * Conclusions that count as a real failure. `cancelled` doesn't: a newer push cancels the
 * older run (concurrency `cancel-in-progress`), and nothing failed.
 */
const COUNTED_FAILURES = new Set(["failure", "timed_out"]);

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "pr-outcomes", ...fields }));
}

export class PrOutcomes {
  constructor(
    private readonly store: PrOutcomeStore,
    private readonly host: Pick<CodeHost, "getRepo" | "listRequiredChecks">,
    /** Marks a project's day dirty, so the dashboards rebuild it (AI-624). */
    private readonly markDay: (projectId: string, at: string) => Promise<void>,
  ) {}

  /**
   * A finished check. A failed required check (as the gate counts it: not a review) marks its
   * PRs not green on the first try; a review check that failed adds `<check>@<sha>` to their
   * review failures. Anything else, or a check on no PR, changes nothing. Never throws.
   */
  async checkCompleted(project: Project, repo: string, check: CheckRun): Promise<void> {
    if (check.status !== "completed" || !COUNTED_FAILURES.has(check.conclusion ?? "")) return;
    const numbers = check.pullRequestNumbers.slice(0, MAX_PRS_PER_CHECK);
    if (numbers.length === 0) return;
    try {
      const isReview = REVIEW_CHECKS.includes(check.name);
      // A review agent that errored reports `neutral` (not failing); `cancelled` isn't a finding.
      const review =
        isReview && check.conclusion === "failure" ? `${check.name}@${check.headSha}` : null;
      const ci = !isReview && (await this.isRequired(repo, check.name));
      if (!ci && !review) return;
      for (const n of numbers) {
        await this.store.noteFailure(project.id, repo, n, { ci, review });
      }
    } catch (err) {
      log("ERROR", "failed check not recorded on its PR", {
        projectId: project.id,
        repo,
        check: check.name,
        error: String(err),
      });
    }
  }

  /** A PR merged into the default branch, linked to `ticketKey` (or none). Never throws. */
  async merged(
    project: Project,
    repo: string,
    number: number,
    mergedAt: string,
    ticketKey: string | null,
  ): Promise<void> {
    try {
      await this.store.markMerged(project.id, repo, number, mergedAt, ticketKey);
      await this.markDay(project.id, mergedAt);
    } catch (err) {
      log("ERROR", "merged PR not recorded", {
        projectId: project.id,
        repo,
        pr: number,
        error: String(err),
      });
    }
  }

  /** Whether the default branch's rules require a check of this name (both reads cached). */
  private async isRequired(repo: string, name: string): Promise<boolean> {
    const branch = (await this.host.getRepo(repo))?.defaultBranch;
    if (!branch) return false;
    return (await this.host.listRequiredChecks(repo, branch)).some((r) => r.name === name);
  }
}
