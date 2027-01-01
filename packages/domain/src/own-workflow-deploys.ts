import {
  type CodeHost,
  Deployment,
  type DeploymentStore,
  type Project,
  type WorkflowRun,
} from "@andy/contracts";
import { deployOutcome, runUrl } from "./deploy-fixes";

/**
 * Deployments of an `own-workflow` project (AI-1515, ADR-0763). Its own workflow reports nothing,
 * so the signed `workflow_run` event is the record: each finished run of the workflow file named in
 * its settings, on the default branch, started by `push` or `workflow_dispatch`, is one prod
 * deployment (`deployOutcome`). A cancelled or skipped run is none: the next run carries its
 * commits. What is recorded comes from the event and the project's settings. The code host is asked
 * only whether the commit is on the default branch: the event names a tag in the field it names a
 * branch in.
 */

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "own-workflow-deploys", ...fields }));
}

type OwnWorkflowProject = Pick<
  Project,
  "id" | "repos" | "deployKind" | "deployWorkflow" | "deployUrl"
>;

type BranchReads = Pick<CodeHost, "branchSha" | "headContains">;

/**
 * Why the run isn't recorded: the default branch (the branch itself, never a tag of that name)
 * doesn't hold commit `sha`, or the code host can't say. Null when it does. The tip is read first:
 * a compare by name could resolve to the tag.
 */
async function offBranchWhy(codeHost: BranchReads, repo: string, branch: string, sha: string) {
  const tip = await codeHost.branchSha(repo, branch);
  const onDefault = tip === null ? null : await codeHost.headContains(repo, tip, sha);
  if (onDefault === true) return null;
  return onDefault === false
    ? "its commit isn't on the default branch"
    : "the code host couldn't say whether its commit is on the default branch: redeliver the event to retry";
}

/**
 * Records a finished run when it is one of the project's deploys. Safe to repeat: each
 * attempt of a run is recorded once, known by its start time, so a redelivery adds nothing. A
 * re-run is its own deployment even with the same result: re-running an older good deploy puts its
 * commit live again. Returns the deployment this call recorded, else null. Never throws: a failed
 * read or store write is logged, and redelivering the event records it.
 */
export async function recordOwnWorkflowDeploy(
  deployments: Pick<DeploymentStore, "latestGood" | "recordRun">,
  codeHost: BranchReads,
  project: OwnWorkflowProject,
  repo: string,
  run: WorkflowRun,
): Promise<Deployment | null> {
  if (project.deployKind !== "own-workflow") return null;
  const status = deployOutcome(repo, project, run);
  if (!status) return null;
  const fields = { projectId: project.id, repo, runId: run.id, status };
  const { startedAt, finishedAt, headBranch } = run;
  const fullSha = Deployment.shape.gitSha.safeParse(run.headSha).success;
  // `headBranch` is set whenever there is an outcome: it is the default branch's name.
  if (!headBranch || !startedAt || !finishedAt || !fullSha) {
    log("WARNING", "deploy run not recorded: the event lacks its times or full commit", fields);
    return null;
  }
  try {
    const why = await offBranchWhy(codeHost, repo, headBranch, run.headSha);
    if (why !== null) {
      log("WARNING", `deploy run not recorded: ${why}`, fields);
      return null;
    }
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
    return recorded;
  } catch (err) {
    log("ERROR", "deploy run not recorded: redeliver the event to retry", {
      ...fields,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return null;
  }
}
