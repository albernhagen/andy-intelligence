import type { CodeHost, CommitCheck } from "@andy/contracts";

/**
 * AI-1146 (ADR-0480): whether the `task-evals` check holds platform PRs. Off (Andy, Dec 22)
 * until the evals are fast and reliable: runs took 47 to 69 minutes and passed at most 1 of 5
 * cases. Andy is asked before it turns back on. The check stays required on `main`, so turning
 * this on needs no ruleset edit.
 */
export const TASK_EVALS_HOLD_PRS = false;

/** AI-1120: marks a check that holds its PR whatever `TASK_EVALS_HOLD_PRS` says. */
const HOLDS = Symbol("task-evals check holds its PR");

/**
 * AI-1120: the check for an Improve PR (`isImproveBranch`), or for a PR that can't be read: it
 * keeps its real state, so a run in progress or a failed score keeps the PR unmerged.
 */
export function holding(check: CommitCheck): CommitCheck {
  return Object.assign({ ...check }, { [HOLDS]: true });
}

/**
 * AI-1146: the check as posted when evals don't hold PRs. It is always completed, so the
 * required check never waits: in progress (a run going, or waiting on another) becomes neutral
 * and says the result reports here when the run ends; a failure becomes neutral with its title
 * and text kept, so the score still shows on the PR. Success and neutral pass through.
 */
export function reportOnly(check: CommitCheck): CommitCheck {
  if (HOLDS in check) return check;
  const note = "Evals report only for now: this check doesn't hold the PR.";
  if (check.status !== "completed") {
    return {
      ...check,
      status: "completed",
      conclusion: "neutral",
      title: `${check.title} (not holding this PR)`.slice(0, 200),
      summary:
        `${note} The result replaces this check when the run ends.\n\n${check.summary}`.slice(
          0,
          4000,
        ),
    };
  }
  if (check.conclusion === "failure") {
    return {
      ...check,
      conclusion: "neutral",
      title: `${check.title} (not holding this PR)`.slice(0, 200),
      summary: `${note}\n\n${check.summary}`.slice(0, 4000),
    };
  }
  return check;
}

/**
 * AI-1146: the code host the eval service posts through, with every `task-evals` check passed
 * through `reportOnly` while `hold` is off. Every other call goes to `host` unchanged.
 */
export function reportingOnly<T extends Pick<CodeHost, "postCheck">>(
  host: T,
  hold: boolean = TASK_EVALS_HOLD_PRS,
): T {
  if (hold) return host;
  const postCheck: CodeHost["postCheck"] = (repo, sha, check) =>
    host.postCheck(repo, sha, reportOnly(check));
  return new Proxy(host, {
    get(target, key) {
      if (key === "postCheck") return postCheck;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}
