import { ConfigProposalDiff, type ConfigChange } from "@andy/contracts";

/**
 * The "Repeated problems" PR check (AI-519): what one PR's check shows of its project's repeated
 * problems waiting for the next Improve run (AI-1118; pending proposals before). Only structured
 * fields go out (kind slug, source, counts, whether this PR is
 * evidence), never proposed text or reviewer-written examples: the check's log is public.
 */
export interface RepeatedProblem {
  kind: string;
  source: "review_findings" | "agent_tasks";
  /** Distinct PRs or agent tasks behind the problem. */
  count: number;
  /** This PR is one of the problem's evidence PRs. */
  thisPr: boolean;
}

/** Problems shown per check, the ones naming this PR first. */
export const PR_CHECK_MAX_PROBLEMS = 20;

export function repeatedProblemsForPr(
  waiting: readonly ConfigChange[],
  repo: string,
  pullNumber: number,
  max: number = PR_CHECK_MAX_PROBLEMS,
): RepeatedProblem[] {
  const sameRepo = (r: string) => r.toLowerCase() === repo.toLowerCase();
  const problems: RepeatedProblem[] = [];
  for (const change of waiting) {
    if (change.status !== "for_improve") continue;
    const diff = ConfigProposalDiff.safeParse(change.diff);
    if (!diff.success) continue;
    const d = diff.data;
    problems.push(
      d.source === "agent_tasks"
        ? { kind: d.kind, source: d.source, count: d.tasks.length, thisPr: false }
        : {
            kind: d.kind,
            source: "review_findings",
            count: d.pulls.length,
            thisPr: d.pulls.some((p) => p.number === pullNumber && sameRepo(p.repo)),
          },
    );
  }
  return problems
    .sort(
      (a, b) =>
        Number(b.thisPr) - Number(a.thisPr) || b.count - a.count || a.kind.localeCompare(b.kind),
    )
    .slice(0, max);
}
