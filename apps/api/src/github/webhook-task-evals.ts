import type { CodeHostEvent, PullRequest } from "@andy/contracts";
import type { ChangeRecords } from "@andy/domain";
import type { Services } from "../services";
import { bounded } from "./webhook-bounded";

// AI-884 (ADR-0401), split from webhooks.ts (max-lines): a platform PR that changes the agent
// tool or procedure files gets a task eval run on its head (`TaskEvalService.pullRequestUpdated`
// checks the repo, draft, fork and changed paths). AI-941 (ADR-0507), the same epic's measuring:
// a closed PR goes to the change records, which record a merged improvement.

/** The PR events that may start a run: opened, reopened, turned ready for review, pushed. */
export const PR_COMMIT_ACTIONS: ReadonlySet<string> = new Set([
  "opened",
  "reopened",
  "ready_for_review",
  "synchronize",
]);

type EvalRunStart = (repo: string, pr: PullRequest) => Promise<string>;

/** The webhook's dep: a PR opened, reopened, turned ready or pushed; resolves to the log line. */
export interface EvalRunDeps {
  onPullRequestForEvals?: EvalRunStart;
  /** AI-941: every recorded PR event, after its ticket move; acts on merges. Never throws. */
  changeRecords?: Pick<ChangeRecords, "pullRequestClosed"> | null;
}

/** The webhook deps, when the API has task evals or change records; spread into `WebhookDeps`. */
export function evalRunsOnPrs(
  taskEvals: Services["taskEvals"],
  changeRecords: Services["changeRecords"] = null,
): EvalRunDeps {
  if (!taskEvals) return { changeRecords };
  return {
    onPullRequestForEvals: (repo, pr) => taskEvals.pullRequestUpdated(repo, pr),
    changeRecords,
  };
}

/**
 * A first delivery of one of those PR events: hands the PR on, waited on for at most 3 s (it reads
 * the changed files and may start the first case), and logs what happened. Never throws.
 */
export async function evalRunOnPrUpdate(
  start: EvalRunStart | undefined,
  record: CodeHostEvent,
  projectId: string,
  step: <T>(name: string, fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  if (!start || record.kind !== "pull_request" || !PR_COMMIT_ACTIONS.has(record.action)) return;
  const pr = record.pullRequest;
  const work = step("task eval run", () => start(record.repo, pr)).then((outcome) => {
    const fields = { component: "github-webhook", deliveryId: record.deliveryId, pr: pr.number };
    console.log(
      JSON.stringify({ severity: "INFO", message: "webhook task eval run", ...fields, outcome }),
    );
  });
  await bounded("task eval run", work, projectId);
}
