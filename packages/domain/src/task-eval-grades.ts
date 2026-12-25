import type { Run } from "@andy/contracts";

// Split from task-evals.ts (AI-1193: max-lines): what an eval task's graders and timing say.

/** AI-1193: a task's wall time in seconds: its reported one, else from its start to its end. */
export function secondsOf(task: Run): number | null {
  const wall = task.usage?.wallMs;
  if (typeof wall === "number") return wall / 1000;
  if (!task.startedAt || !task.endedAt) return null;
  return Math.max(0, (Date.parse(task.endedAt) - Date.parse(task.startedAt)) / 1000);
}

/** The graders' verdict on a task that finished: what failed, if anything. */
export function gradeOf(task: Run): {
  failedCheck: string | null;
  met: number | null;
  total: number | null;
  problem: string | null;
} {
  const grade = task.evalGrade;
  const ref = task.evalCase;
  let failedCheck: string | null = null;
  let met: number | null = null;
  let total: number | null = null;
  const problems: string[] = [];
  if (task.step === "build" || task.step === "fix") {
    if (!grade?.checks) {
      problems.push(
        `The checks didn't run after the task${grade?.problem ? `: ${grade.problem}` : "."}`,
      );
    } else if (!grade.checks.passed) {
      failedCheck = grade.checks.failedCheck;
      problems.push(
        `A check failed with the hidden tests copied in: ${failedCheck ?? grade.checks.problem ?? "unknown"}.`,
      );
    }
  }
  // AI-1136: a review case passes only when its findings meet every expectation.
  if (task.step === "review") {
    const findings = grade?.findings ?? null;
    if (!findings) problems.push("The review's findings weren't graded.");
    else if (!findings.passed) problems.push(findings.failures.join(" ") || "Its findings missed.");
  }
  const criteria = ref?.criteria ?? [];
  if ((task.step === "build" || task.step === "refine") && criteria.length > 0) {
    total = criteria.length;
    if (!ref?.judgeModel) {
      problems.push("No judge: the project's cheap tier has no subscription route on Claude Code.");
    } else if (grade?.criteria?.length !== criteria.length) {
      problems.push(
        `The judge didn't mark every criterion${grade?.problem ? `: ${grade.problem}` : "."}`,
      );
    } else {
      met = grade.criteria.filter((m) => m.met).length;
      const first = grade.criteria.findIndex((m) => !m.met);
      if (first >= 0) {
        problems.push(
          `The judge marked ${total - met} of ${total} criteria not met; first: ${criteria[first] ?? ""} (${grade.criteria[first]?.why ?? ""}).`,
        );
      }
    }
  }
  return { failedCheck, met, total, problem: problems.length > 0 ? problems.join(" ") : null };
}
