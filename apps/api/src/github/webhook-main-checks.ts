import type { CodeHost, CodeHostEvent, Project } from "@andy/contracts";
import { type ChecksRunning, lookAtMain } from "@andy/domain";
import { errorText, log, type WebhookDeps } from "./webhook-deps";

// AI-1566: a check finished on the default branch, a PR queued for a merge or not.

/**
 * Starts or settles main's re-run round (`lookAtMain`), then lets the PRs that waited for main go
 * on. Waits while other required checks run on the commit, so one look sees them all. Logged, never
 * thrown: the next event on main, or the hourly open PR pass, looks again.
 */
export async function onMainChecked(
  deps: Pick<WebhookDeps, "codeHost" | "mergeQueue" | "onMainChecked">,
  record: CodeHostEvent,
  project: Project,
  checksRunning: ChecksRunning | null,
): Promise<void> {
  const queue = deps.mergeQueue;
  if (!queue) return;
  const { repo, deliveryId } = record;
  try {
    const at = await mainCommitOf(deps.codeHost, record);
    const tip = at && (await deps.codeHost.branchSha(repo, at.branch));
    if (!tip) return;
    if (at.sha !== tip) {
      // An older commit only matters while its re-run goes: a pass there files the flaky check.
      const rerun = (await queue.state(repo)).mainRerun;
      if (rerun?.sha !== at.sha || rerun.outcome !== "running") return;
    }
    if (checksRunning && (await checksRunning())) return;
    const main = await lookAtMain(queue, project.id, { repo, sha: at.sha, tip });
    if (main === "passed" || main === "running") await deps.onMainChecked?.(project.id);
  } catch (err) {
    log("ERROR", "webhook main checks failed", { deliveryId, error: errorText(err) });
  }
}

/**
 * The default branch's commit a delivery says something new about, else null: one of its required
 * checks finished, or a workflow ended red there. GitHub refuses to re-run a job while its workflow
 * still runs, so the workflow's end is when a refused re-run can start. A PR's check makes no
 * GitHub call; the reads here are cached by the code host.
 */
async function mainCommitOf(
  host: Pick<CodeHost, "getRepo" | "listRequiredChecks">,
  record: CodeHostEvent,
): Promise<{ sha: string; branch: string } | null> {
  const said = record.action === "completed" ? finishedOn(record) : null;
  if (!said) return null;
  const branch = (await host.getRepo(record.repo))?.defaultBranch;
  if (!branch || (said.branch !== null && said.branch !== branch)) return null;
  const { check, sha } = said;
  if (check === null) return { sha, branch };
  const required = await host.listRequiredChecks(record.repo, branch);
  return required.some((r) => r.name === check) ? { sha, branch } : null;
}

/** The commit and branch of a finished check, or of a workflow that ended red (`check` null). */
function finishedOn(record: CodeHostEvent) {
  if (record.kind === "check_run") {
    const { headSha: sha, headBranch, name: check, pullRequestNumbers } = record.checkRun;
    // Main's own checks name no PR.
    return pullRequestNumbers.length > 0 ? null : { sha, branch: headBranch ?? null, check };
  }
  if (record.kind !== "workflow_run") return null;
  const { headSha: sha, headBranch, conclusion } = record.workflowRun;
  if (headBranch === null || (conclusion !== "failure" && conclusion !== "timed_out")) return null;
  return { sha, branch: headBranch, check: null };
}
