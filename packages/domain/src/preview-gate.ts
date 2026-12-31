// AI-881: an agent PR on a project with previews stays draft until its preview check passes. The
// merge queue merges any clean non-draft PR under all-clean, so the check's proof comes first.
import type { Run, StoredPreviewVerdict } from "@andy/contracts";
import type { FailedCheck } from "./review-comments";

/** The name a failed preview check carries among a fix task's failing checks and its cap note. */
export const PREVIEW_CHECK_NAME = "preview-check";

/** Characters of failed criteria and evidence a fix task's prompt gets (the logs' share). */
export const PREVIEW_FAILURE_MAX_CHARS = 8_000;

/** The criteria a verdict failed, with their evidence; empty when it passed or skipped them all. */
export function failedPreviewCriteria(
  verdict: StoredPreviewVerdict,
): { key: string; criterion: string; evidence: string[]; screenshots: string[] }[] {
  return verdict.tickets.flatMap((t) =>
    t.criteria
      .filter((c) => c.result === "fail")
      .map((c) => ({
        key: t.key,
        criterion: c.criterion,
        evidence: c.evidence.map((e) => `${e.kind}: ${e.detail}`),
        screenshots: c.screenshots.map((s) => s.caption),
      })),
  );
}

/**
 * What an accepted preview verdict does to its draft PR: `ready` when no criterion failed (every
 * one passed or was skipped), `fix` when any failed. Read from the criteria, not the top-level
 * verdict, so the rule doesn't hang on how a ticket's outcome is derived.
 */
export function previewGateAction(verdict: StoredPreviewVerdict): "ready" | "fix" {
  return failedPreviewCriteria(verdict).length === 0 ? "ready" : "fix";
}

/**
 * The PR head's failed preview check as a fix task's failing check (AI-881): the newest accepted
 * verdict of the ticket's preview-check runs for `headSha`, its failed criteria and evidence as
 * the "log" (untrusted data, model-written from the preview). Null when no verdict was accepted
 * for that head or it failed nothing.
 */
export function previewFailureOn(
  runs: readonly Run[],
  ticketId: string,
  headSha: string,
): FailedCheck | null {
  const latest = runs
    .filter(
      (r) =>
        r.ticketId === ticketId &&
        r.step === "preview-check" &&
        r.previewCheck?.gitSha === headSha &&
        r.previewVerdict !== null,
    )
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
  const verdict = latest?.previewVerdict;
  if (!verdict) return null;
  const failed = failedPreviewCriteria(verdict);
  if (failed.length === 0) return null;
  const log = JSON.stringify({ summary: verdict.summary, failedCriteria: failed }, null, 2);
  return { name: PREVIEW_CHECK_NAME, log: log.slice(0, PREVIEW_FAILURE_MAX_CHARS) };
}

/** The Needs-you note's line for a PR whose preview check still fails at the fix cap. */
export function previewFailureLine(failure: FailedCheck | null): string {
  if (!failure?.log) return "";
  try {
    const parsed = JSON.parse(failure.log) as { failedCriteria?: { criterion: string }[] };
    const names = (parsed.failedCriteria ?? []).map((c) => c.criterion);
    return names.length > 0 ? ` Failed preview criteria: ${names.join("; ")}.` : "";
  } catch {
    // Cut past the cap: the PR's preview-check table still has every criterion.
    return " The preview check failed: see the PR's preview-check table.";
  }
}

/** A fix task prompt's opening lines for its failing checks: CI checks, the preview check, both. */
export function failingCheckLines(failures: readonly FailedCheck[]): string[] {
  const preview = failures.some((f) => f.name === PREVIEW_CHECK_NAME);
  return [
    ...(failures.some((f) => f.name !== PREVIEW_CHECK_NAME)
      ? ["Required CI checks failed on this pull request's head."]
      : []),
    ...(failures.some((f) => f.alerts)
      ? [
          `${failures.flatMap((f, i) => (f.alerts ? [`Entry ${i + 1}`] : [])).join(" and ")} of the failing checks is a code scanning tool: it lists each alert that blocks the merge as \`path:line: message\`. You can't run that tool here, so don't stop because you can't reproduce it: read the code each alert names and change it so the alert no longer applies. Never suppress, exclude or dismiss an alert; if one isn't a real problem, return \`not_fixed\` and say why.`,
        ]
      : []),
    ...(preview
      ? [
          `The preview check found acceptance criteria failing on this head's preview: the \`${PREVIEW_CHECK_NAME}\` entry lists them with the evidence it saw.`,
        ]
      : []),
  ];
}
