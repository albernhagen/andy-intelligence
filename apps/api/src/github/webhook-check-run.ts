import type { CodeHostEvent, Project } from "@andy/contracts";
import { type ChecksRunning, requiredChecksRunning } from "@andy/domain";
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

/** AI-726: a workflow run finished (first delivery only): a failed deploy files its fix ticket. */
export async function onWorkflowRunFinished(
  deps: Pick<WebhookDeps, "deployFixes">,
  record: CodeHostEvent,
  project: Project,
  step: Step,
): Promise<void> {
  if (record.kind !== "workflow_run" || record.action !== "completed") return;
  await step("deploy fix", async () =>
    deps.deployFixes?.workflowRunCompleted(project, record.repo, record.workflowRun),
  );
}
