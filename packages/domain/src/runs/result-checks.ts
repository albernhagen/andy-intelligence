// Part of the run service (AI-727: split from runs.ts). Checks on a build, sync or fix run's reported result, and the comments they post.
import {
  PACKAGE_LIMITS,
  PlanPackages,
  FixOutput,
  type FixRunRecord,
  SYNC_STOP_OUTCOMES,
  SyncOutput,
  type Run,
  type RunHandle,
  type SyncRunRecord,
  type Ticket,
} from "@andy/contracts";
import type { PlanState } from "../plans";
import { DomainError } from "../errors";
import type { RunResult } from "./shared";

/**
 * What a build start runs, from the plan policy and the ticket's plan (ADR-0050). An approved,
 * fresh plan goes into the build's prompt whatever the policy. A plan awaiting Andy (or still
 * running) blocks the build. Otherwise, when the policy needs a plan, a plan run goes first;
 * an automatic retry of a build never turns into a plan run, it stops instead.
 */
export function buildGate(
  required: boolean,
  plan: PlanState,
  ticket: Pick<Ticket, "key">,
  retryOf?: Run,
): { step: "build" | "plan"; approved: Run | null } {
  if (plan.kind === "approved") return { step: "build", approved: plan.run };
  if (plan.kind === "awaiting" || plan.kind === "planning") {
    throw new DomainError("not_buildable", `${ticket.key}'s plan awaits Andy's decision`, [
      "approve or reject it in the ticket's Activity (or MCP approve_plan / reject_plan)",
    ]);
  }
  if (!required) return { step: "build", approved: null };
  if (retryOf) {
    throw new DomainError("not_buildable", `${ticket.key}'s approved plan is no longer valid`, [
      "start the build again: a new plan task goes first",
    ]);
  }
  return { step: "plan", approved: null };
}

/**
 * AI-386: refuses a build whose approved plan's packages can't be installed: over the cap (a
 * plan stored before a cap change), or on the local runner, which has no trusted install step.
 */
export function checkPlanPackages(
  ticket: Pick<Ticket, "key">,
  approved: Run | null,
  local: boolean,
): void {
  const packages = approved?.plan?.packages ?? [];
  if (packages.length === 0) return;
  const parsed = PlanPackages.safeParse(packages);
  if (!parsed.success) {
    throw new DomainError(
      "not_buildable",
      `${ticket.key}'s plan names packages the build can't install`,
      [
        issuesOf(parsed.error),
        `limit: ${PACKAGE_LIMITS.maxPackages} per ticket; reject the plan with a reason`,
      ],
    );
  }
  if (local) {
    throw new DomainError(
      "not_buildable",
      `${ticket.key}'s plan names packages, and the local runner can't install them`,
      ["run this build on GitHub Actions (set its Runs on to GitHub Actions)"],
    );
  }
}

/** Up to five schema issues, one line. */
export function issuesOf(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "result"}: ${i.message}`)
    .join("; ");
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
  if (out.outcome !== "fixed") return { record, summary: out.summary, error: null };
  const pushed =
    result.branch === base.branch && /^[0-9a-f]{40}$/.test(result.headSha ?? "")
      ? result.headSha!
      : null;
  if (!pushed) {
    return {
      record: { ...record, outcome: null },
      summary: out.summary,
      error: "It finished without pushing a fix to the PR branch.",
    };
  }
  return { record: { ...record, pushedSha: pushed }, summary: out.summary, error: null };
}

/** The ticket comment for a fix run's report: what happened to the PR, in plain words. */
export function fixComment(
  run: Run,
  fixed: FixRunRecord,
  status: "succeeded" | "failed",
  error: string | null,
  summary: string | null,
): string {
  const pr = `PR #${fixed.number}`;
  const checks = fixed.checks.join(", ");
  const detail = summary ? `\n\n${summary}` : "";
  if (status === "succeeded" && fixed.outcome === "fixed" && fixed.pushedSha) {
    return `Pushed a fix for ${checks} to ${pr} (${fixed.pushedSha.slice(0, 7)}); its checks and reviews rerun on the new head.${detail}`;
  }
  if (status === "succeeded" && fixed.outcome === "not_fixed") {
    return `Needs you: the fix task couldn't fix ${checks} on ${pr}.${fixed.reason ? ` ${fixed.reason}` : ""} Nothing was pushed; no fix task runs on this head again.${detail}`;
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
      return `Needs you: the update-from-main task couldn't bring ${pr} up to date with main (${synced.outcome === "conflict_unresolved" ? "a conflict it couldn't resolve" : "the project's checks failed after the merge"})${files ? `. Files: ${files}${more}` : ""}.${synced.reason ? ` ${synced.reason}` : ""} Nothing was pushed. A stopped head gets one more update from main after 24 hours if it still conflicts, and never more. Merge main into the branch by hand (runbook agent-runs.md).${detail}`;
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
