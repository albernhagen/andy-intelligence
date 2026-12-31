import { Deployment, type DeploymentStore, type Project, type WorkflowRun } from "@andy/contracts";
import { deployRunOutcome, runUrl } from "./deploy-fixes";

/**
 * Deployments of an `own-workflow` project (AI-1515, ADR-0763). Its own workflow reports nothing,
 * so the signed `workflow_run` event is the record: each finished run of the workflow file named in
 * its settings, on the default branch, started by `push` or `workflow_dispatch`, is one prod
 * deployment. A cancelled or skipped run is none: the next run carries its commits. Everything
 * comes from the event and the project's settings, so this makes no code host call.
 */

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "own-workflow-deploys", ...fields }));
}

type OwnWorkflowProject = Pick<
  Project,
  "id" | "repos" | "deployKind" | "deployWorkflow" | "deployUrl"
>;

/** How a run of the project's own deploy workflow ended; null when it isn't one of its deploys. */
function ownDeployOutcome(project: OwnWorkflowProject, repo: string, run: WorkflowRun) {
  if (project.deployKind !== "own-workflow" || project.deployWorkflow === null) return null;
  const same = (other: string | null | undefined) => other?.toLowerCase() === repo.toLowerCase();
  // Releases are read from the project's first repo, so only its runs are the project's deploys.
  if (!same(project.repos[0]) || !same(run.headRepo)) return null;
  return deployRunOutcome(repo, `.github/workflows/${project.deployWorkflow}`, run);
}

/**
 * Records a finished run when it is one of the project's deploys. Safe to repeat: each
 * attempt of a run is recorded once, known by its start time, so a redelivery adds nothing. A
 * re-run is its own deployment even with the same result: re-running an older good deploy puts its
 * commit live again. Never throws: a store error is logged, and redelivering the event records it.
 */
export async function recordOwnWorkflowDeploy(
  deployments: Pick<DeploymentStore, "latestGood" | "recordRun">,
  project: OwnWorkflowProject,
  repo: string,
  run: WorkflowRun,
): Promise<void> {
  const status = ownDeployOutcome(project, repo, run);
  if (!status) return;
  const fields = { projectId: project.id, repo, runId: run.id, status };
  const { startedAt, finishedAt } = run;
  if (!startedAt || !finishedAt || !Deployment.shape.gitSha.safeParse(run.headSha).success) {
    log("WARNING", "deploy run not recorded: the event lacks its times or full commit", fields);
    return;
  }
  try {
    const previous = await deployments.latestGood(project.id, "prod");
    const recorded = await deployments.recordRun({
      projectId: project.id,
      environment: "prod",
      imageDigest: null,
      gitSha: run.headSha,
      kind: "deploy",
      status,
      // One text form, as every other record has: stores and metrics compare times as text.
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(finishedAt).toISOString(),
      actor: "system",
      previousDeploymentId: previous?.id ?? null,
      url: project.deployUrl,
      runUrl: runUrl(repo, run.id),
    });
    log("INFO", recorded ? "deploy run recorded" : "deploy run already recorded", {
      ...fields,
      deploymentId: recorded?.id ?? null,
    });
  } catch (err) {
    log("ERROR", "deploy run not recorded: redeliver the event to retry", {
      ...fields,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
  }
}
