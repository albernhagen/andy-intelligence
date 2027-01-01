import type { CodeHostEvent, Project } from "@andy/contracts";
import { type ChecksRunning, recordOwnWorkflowDeploy, requiredChecksRunning } from "@andy/domain";
import type { Step, WebhookDeps } from "./webhook-deps";

// Split from webhooks.ts (AI-1399): check runs and workflow runs finishing.

/** AI-574: one shared, lazy read of the head's other required checks per finished check. */
export function checksRunningFor(
  deps: Pick<WebhookDeps, "codeHost">,
  record: CodeHostEvent,
): ChecksRunning | null {
  return record.kind === "check_run" && record.action === "completed"
    ? requiredChecksRunning(deps.codeHost, record.repo, record.checkRun)
    : null;
}

/** A check finished (first delivery only): the fix-run dispatcher, then the dashboards' record. */
export async function onCheckFinished(
  deps: Pick<WebhookDeps, "onCheckCompleted" | "prOutcomes">,
  record: CodeHostEvent,
  project: Project,
  checksRunning: ChecksRunning | null,
  step: Step,
): Promise<void> {
  if (record.kind !== "check_run" || record.action !== "completed") return;
  const check = record.checkRun;
  await step("check completed", async () => {
    await deps.onCheckCompleted?.(project, check, checksRunning);
    await deps.prOutcomes?.checkCompleted(project, record.repo, check);
  });
}

/**
 * A workflow run finished. AI-1515: a run of the project's own deploy workflow is recorded as a
 * deployment, on a redelivery too (idempotent, so it repairs a record that failed). AI-726: a
 * failed deploy files its fix ticket, first delivery only.
 */
export async function onWorkflowRunFinished(
  deps: Pick<WebhookDeps, "codeHost" | "deployFixes" | "deployments">,
  record: CodeHostEvent,
  project: Project,
  step: Step,
  firstDelivery: boolean,
): Promise<void> {
  if (record.kind !== "workflow_run" || record.action !== "completed") return;
  const { deployments, codeHost } = deps;
  if (deployments) {
    const { repo, workflowRun } = record;
    await step("own deploy", () =>
      recordOwnWorkflowDeploy(deployments, codeHost, project, repo, workflowRun),
    );
  }
  if (!firstDelivery) return;
  await step("deploy fix", async () =>
    deps.deployFixes?.workflowRunCompleted(project, record.repo, record.workflowRun),
  );
}
