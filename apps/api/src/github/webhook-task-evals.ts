import type { CodeHostEvent, PullRequest } from "@andy/contracts";
import type { Services } from "../services";
import { bounded } from "./webhook-bounded";

// AI-884 (ADR-0401), split from webhooks.ts (max-lines): a platform PR that changes the agent
// tool or procedure files gets a task eval run on its head (`TaskEvalService.pullRequestUpdated`
// checks the repo, draft, fork and changed paths).

/** The PR events that may start a run: opened, reopened, turned ready for review, pushed. */
const EVAL_RUN_ACTIONS = new Set(["opened", "reopened", "ready_for_review", "synchronize"]);

type EvalRunStart = (repo: string, pr: PullRequest) => Promise<string>;

/** The webhook's dep: a PR opened, reopened, turned ready or pushed; resolves to the log line. */
export interface EvalRunDeps {
  onPullRequestForEvals?: EvalRunStart;
}

/** The webhook dep, when the API has task evals; spread into `WebhookDeps`. */
export function evalRunsOnPrs(taskEvals: Services["taskEvals"]): EvalRunDeps {
  if (!taskEvals) return {};
  return { onPullRequestForEvals: (repo, pr) => taskEvals.pullRequestUpdated(repo, pr) };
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
  if (!start || record.kind !== "pull_request" || !EVAL_RUN_ACTIONS.has(record.action)) return;
  const pr = record.pullRequest;
  const work = step("task eval run", () => start(record.repo, pr)).then((outcome) => {
    const fields = { component: "github-webhook", deliveryId: record.deliveryId, pr: pr.number };
    console.log(
      JSON.stringify({ severity: "INFO", message: "webhook task eval run", ...fields, outcome }),
    );
  });
  await bounded("task eval run", work, projectId);
}
