// Part of the run service (AI-727: split from runs.ts). Checks on a build, sync or fix run's reported result, and the comments they post.
import {
  FixOutput,
  type GoModuleNeed,
  type HandOff,
  type FixRunRecord,
  SYNC_STOP_OUTCOMES,
  SyncOutput,
  type Run,
  type RunHandle,
  type SyncRunRecord,
  type UnrunCheck,
} from "@andy/contracts";
import type { RunResult } from "./shared";
import { prNumberOf } from "../agent-pr-runs";
import { mergedPrSentence } from "../conflict-source";
import { CHECKS_FAILED, NOT_PUSHED, TEXT_ONLY_PREFIX } from "../fix-no-push";
import { testFilesIn } from "../main-fixed-checks";

/** Up to five schema issues, one line. */
export function issuesOf(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "result"}: ${i.message}`)
    .join("; ");
}

/** AI-1529: the test files the task's failed checks named, from its reason and their output. */
function failedFilesOf(out: { reason: string; verification: Run["verification"] }) {
  const outputs = out.verification.filter((c) => !c.passed).map((c) => c.output);
  const failedFiles = testFilesIn([out.reason, ...outputs]);
  return failedFiles.length > 0 ? { failedFiles } : {};
}

/**
 * Checks a sync run's report (AI-72): `already_current` from the executor's own check; else the
 * agent's checked result. `synced` needs the push of the run's own branch with a commit SHA; a
 * stop outcome stands whatever the run's status. The record keeps the PR the run started on.
 */
export function checkSync(
  run: Run,
  result: RunResult,
): { record: SyncRunRecord | null; summary: string | null; error: string | null } {
  const base = run.syncRun;
  if (!base)
    return { record: null, summary: null, error: "The agent task has no pull request recorded." };
  if (result.alreadyCurrent === true && result.status === "succeeded") {
    return {
      record: { ...base, outcome: "already_current" },
      summary: "The PR already contained main; nothing to do.",
      error: null,
    };
  }
  const parsed = SyncOutput.safeParse(result.output);
  if (!parsed.success) {
    return {
      record: base,
      summary: null,
      error: `Its result was rejected (${issuesOf(parsed.error)}).`,
    };
  }
  const out = parsed.data;
  const record: SyncRunRecord = {
    ...base,
    outcome: out.outcome,
    conflictFiles: out.conflictFiles,
    reason: out.reason.trim() || null,
    ...(out.outcome === "checks_failed" ? failedFilesOf(out) : {}),
  };
  if (out.outcome !== "synced") return { record, summary: out.summary, error: null };
  const pushed =
    result.branch === base.branch && /^[0-9a-f]{40}$/.test(result.headSha ?? "")
      ? result.headSha!
      : null;
  if (!pushed) {
    return {
      record: { ...record, outcome: null },
      summary: out.summary,
      error: "It finished without pushing the merge to the PR branch.",
    };
  }
  return { record: { ...record, pushedSha: pushed }, summary: out.summary, error: null };
}

/**
 * Checks a fix run's report (AI-443): the agent's checked result. `fixed` needs the push of the
 * run's own branch with a commit SHA. The record keeps the PR and head the run started on.
 */
export function checkFix(
  run: Run,
  result: RunResult,
): { record: FixRunRecord | null; summary: string | null; error: string | null } {
  const base = run.fixRun;
  if (!base)
    return { record: null, summary: null, error: "The agent task has no pull request recorded." };
  const parsed = FixOutput.safeParse(result.output);
  if (!parsed.success) {
    return {
      record: base,
      summary: null,
      error: `Its result was rejected (${issuesOf(parsed.error)}).`,
    };
  }
  const out = parsed.data;
  const record: FixRunRecord = { ...base, outcome: out.outcome, reason: out.reason.trim() || null };
  // AI-831: an answer pushes nothing; the publish job posted the replies (it fails the run if not).
  if (out.outcome === "answered") {
    // Only a run the control plane marked answerable may answer: no failed CI check, no blocker
    // or security finding (ADR-0293). The agent's own word doesn't decide it. AI-1391: a refused
    // answer isn't a failed task: it fixed nothing (`not_fixed`), and a retry is told so.
    const textOnly = (why: string) => ({
      record: { ...record, outcome: "not_fixed" as const, reason: `${TEXT_ONLY_PREFIX}${why}` },
      summary: out.summary,
      error: null,
    });
    if (!base.answerable) {
      return textOnly(
        ", but they need a code change (a failed CI check, a blocker or a security finding); nothing was pushed.",
      );
    }
    const answers = out.replies.filter((r) => r.answer === "not_a_problem");
    if (answers.length === 0 || answers.length !== out.replies.length) {
      return textOnly(" but gave no answers, or also claimed fixes; nothing was pushed.");
    }
    return { record, summary: out.summary, error: null };
  }
  if (out.outcome !== "fixed") {
    // AI-1529: stopped by failing checks, the executor's or its own; not by its own decision.
    const failing = CHECKS_FAILED.test(out.reason) || out.verification.some((c) => !c.passed);
    const stopped = failing ? { ...record, ...failedFilesOf(out) } : record;
    return { record: stopped, summary: out.summary, error: null };
  }
  const pushed =
    result.branch === base.branch && /^[0-9a-f]{40}$/.test(result.headSha ?? "")
      ? result.headSha!
      : null;
  if (!pushed) {
    return {
      record: { ...record, outcome: null },
      summary: out.summary,
      error: NOT_PUSHED,
    };
  }
  return { record: { ...record, pushedSha: pushed }, summary: out.summary, error: null };
}

/** AI-1575: the number of the PR a build opened, or a sync or fix pushed to; null when none did. */
export function publishedPr(
  built: Pick<BuildRecord, "pullRequest"> | null,
  ...pushes: (Pick<FixRunRecord | SyncRunRecord, "number" | "pushedSha"> | null)[]
): number | null {
  if (built?.pullRequest) return prNumberOf({ links: { pullRequest: built.pullRequest } });
  return pushes.find((p) => p?.pushedSha)?.number ?? null;
}

/** AI-1529: when one more fix task may still come, for a comment that says none will. */
const FOLLOWS_MAIN =
  ", unless a later merge to main changes a test file the checks failed in that this PR doesn't change: main is then merged in and one more may run";

/** The ticket comment for a fix run's report: what happened to the PR, in plain words. */
export function fixComment(
  run: Run,
  fixed: FixRunRecord,
  status: "succeeded" | "failed",
  /** `mayFollowMain` (AI-1547): main fixing the tests may still bring one more fix on the head. */
  {
    error,
    summary,
    mayFollowMain,
  }: { error: string | null; summary: string | null; mayFollowMain: boolean },
): string {
  const pr = `PR #${fixed.number}`;
  const checks = fixed.checks.join(", ");
  const detail = summary ? `\n\n${summary}` : "";
  if (status === "succeeded" && fixed.outcome === "fixed" && fixed.pushedSha) {
    return `Pushed a fix for ${checks} to ${pr} (${fixed.pushedSha.slice(0, 7)}); its checks and reviews rerun on the new head.${detail}`;
  }
  if (status === "succeeded" && fixed.outcome === "answered") {
    return `Answered the review findings on ${pr} in a comment; nothing was pushed. The failed reviews run again on this head to read the answers.${detail}`;
  }
  if (status === "succeeded" && fixed.outcome === "not_fixed") {
    return `Needs you: the fix task couldn't fix ${checks} on ${pr}.${fixed.reason ? ` ${fixed.reason}` : ""} Nothing was pushed; no fix task runs on this head again${mayFollowMain ? FOLLOWS_MAIN : ""}.${detail}`;
  }
  return `Needs you: the fix task for ${checks} on ${pr} failed.${error ? ` ${error}` : ""} Nothing was pushed (${run.id}).${detail}`;
}

/** The tooling files a run reported, capped and cleaned (the publish job's list). */
export function toolingOf(result: RunResult): string[] {
  return (result.toolingFiles ?? [])
    .filter((f) => typeof f === "string" && f.length > 0 && f.length <= 300)
    .slice(0, 50);
}

export const SYNC_FILES_LISTED = 20;

/** The ticket comment for a sync run's report: what happened to the PR, in plain words. */
export function syncComment(
  run: Run,
  synced: SyncRunRecord,
  status: "succeeded" | "failed",
  error: string | null,
  summary: string | null,
): string {
  const pr = `PR #${synced.number}`;
  const files = synced.conflictFiles.slice(0, SYNC_FILES_LISTED).join(", ");
  const more = synced.conflictFiles.length > SYNC_FILES_LISTED ? ", …" : "";
  const detail = summary ? `\n\n${summary}` : "";
  switch (
    status === "failed" && !SYNC_STOP_OUTCOMES.includes(synced.outcome!) ? null : synced.outcome
  ) {
    case "synced":
      return `Merged main into ${pr} and pushed ${synced.pushedSha!.slice(0, 7)}${files ? ` (resolved conflicts in ${files}${more})` : ""}; its checks and reviews rerun on the new head.${detail}`;
    case "already_current":
      return `${pr} already contained main; the update-from-main task did nothing.`;
    case "conflict_unresolved":
    case "checks_failed":
      return `Needs you: the update-from-main task couldn't bring ${pr} up to date with main (${synced.outcome === "conflict_unresolved" ? "a conflict it couldn't resolve" : "the project's checks failed after the merge"})${files ? `. Files: ${files}${more}` : ""}.${mergedPrSentence(synced.mergedPr)}${synced.reason ? ` ${synced.reason}` : ""} Nothing was pushed. A stopped head gets one more update from main after 24 hours if it still conflicts${synced.failedFiles ? ", or as soon as a later merge to main changes a test file the checks failed in" : ""}, and never more. Merge main into the branch by hand (runbook agent-runs.md).${detail}`;
    default:
      return `The update-from-main task of ${pr} failed.${error ? ` ${error}` : ""} Nothing was pushed (${run.id}).${detail}`;
  }
}

/** What a build report leaves on its Run once checked. */
export interface BuildRecord {
  plan: Run["plan"];
  branch: string | null;
  pullRequest: string | null;
  summary: string | null;
  /** Why a reported success counts as a failure; null when it stands. */
  error: string | null;
  toolingFiles: string[];
  verification: Run["verification"];
  /** AI-386: packages the build needed that its plan didn't name. */
  neededPackages: string[];
  /** AI-1474: the Go modules it needed. */
  neededGoModules: GoModuleNeed[];
  /** AI-989: steps left over for a later task or Andy; filed as tickets when the build stands. */
  handOffs: HandOff[];
  /** AI-1557: checks its sandbox couldn't run; settled against the project's CI. */
  unrunChecks: UnrunCheck[];
}

/** The executor handle a dispatched run was recorded with; null if it never got one. */
export function handleOf(run: Run): RunHandle | null {
  if (!run.executor) return null;
  return {
    runId: run.id,
    externalId: run.executor.externalId,
    url: run.links.executorRun ?? null,
    executor: run.executor,
  };
}

/**
 * AI-1495: the stuck job a run let go of, while no second one is recorded: its cancel may have
 * failed, so whoever ends the run then must cancel it too.
 */
export function replacedHandleOf(run: Run): RunHandle | null {
  if (run.executor || !run.runnerRestart) return null;
  const { replaced } = run.runnerRestart;
  return { runId: run.id, externalId: replaced.externalId, url: null, executor: replaced };
}
