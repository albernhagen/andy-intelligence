import type { PreviewCriterionCheck, StoredPreviewVerdict } from "@andy/contracts";
import { PR_BODY_MAX, cell } from "./pr-summary-card";

/**
 * The preview check's results on the PR and the ticket (AI-880, ADR-0458). An accepted verdict
 * (model-written, so untrusted) becomes one row per criterion: its result, what the agent saw and
 * its screenshot captions. On the PR the table sits between its own markers, so a newer head's
 * check replaces it and nothing outside them changes. The screenshots are published as the PR's
 * `preview-check` pull request artifact after the task ends (AI-1139,
 * scripts/preview-shots-report.mjs); the table links its Artifacts tab and the task's log.
 * Every model-written piece goes through `cell`, so it can't break the table, ping anyone,
 * reference an issue or link out.
 */

/** Opens the table. Text between the markers belongs to the control plane and is replaced. */
export const PREVIEW_TABLE_START =
  "<!-- andy-intelligence:preview-check v1 (written by Andy Intelligence; edits inside are replaced) -->";
export const PREVIEW_TABLE_END = "<!-- /andy-intelligence:preview-check -->";
/** The start marker's stable prefix: a later version still finds and replaces an older table. */
const START_PREFIX = "<!-- andy-intelligence:preview-check";
/** How the results open, on the PR and in the ticket comment (which is found by it). */
export const PREVIEW_RESULTS_HEADING = "### Preview check: ";
/** The executor's own run page: the only link the results carry. */
const LOG_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(\/job\/\d+)?$/;
/** Evidence lines one row shows; the task's log has the rest. */
const EVIDENCE_SHOWN = 2;

const RESULT_TEXT: Record<PreviewCriterionCheck["result"], string> = {
  pass: "✅ pass",
  fail: "❌ fail",
  skipped: "⏭️ skipped",
};

export interface PreviewResultsInput {
  verdict: StoredPreviewVerdict;
  /** The head the check ran on. */
  gitSha: string;
  /** The task's log, where its screenshots artifact is; null when unknown. */
  logUrl: string | null;
  /** The checked PR: its Artifacts tab gets the `preview-check` screenshots (AI-1139). */
  pr?: number | null;
}

/** The PR's Artifacts tab, from the log URL's repo; null without a valid log URL and PR. */
export function previewArtifactsUrl(logUrl: string | null, pr: number | null | undefined) {
  if (!logUrl || !LOG_URL.test(logUrl) || !Number.isInteger(pr) || (pr as number) < 1) return null;
  const repo = logUrl.split("/").slice(3, 5).join("/");
  return `https://github.com/${repo}/pull/${pr}/artifacts`;
}

/** What one row says the agent saw: a skipped check's reason, else evidence and captions. */
function seen(c: PreviewCriterionCheck): string {
  if (c.result === "skipped") return cell(c.reason);
  const parts = [
    ...c.evidence.slice(0, EVIDENCE_SHOWN).map((e) => `${e.kind}: ${e.detail}`),
    ...c.screenshots.map((s) => `screenshot: ${s.caption}`),
  ];
  const more = c.evidence.length - EVIDENCE_SHOWN;
  return [...parts.map(cell), ...(more > 0 ? [`…and ${more} more`] : [])].join(" · ");
}

/** The results, heading and table, without markers: the ticket comment and the PR's table. */
export function renderPreviewResults({ verdict, gitSha, logUrl, pr }: PreviewResultsInput): string {
  const shots = verdict.tickets.some((t) => t.criteria.some((c) => c.screenshots.length > 0));
  // Only an Actions run page: the log URL comes from the executor, and the table must not link out.
  const where = logUrl && LOG_URL.test(logUrl) ? `[the task's log](${logUrl})` : "the task's log";
  const lines = [
    `${PREVIEW_RESULTS_HEADING}${verdict.verdict === "pass" ? "passed" : "failed"}`,
    "",
    `Checked \`${gitSha.slice(0, 7)}\` on the PR's preview. Model-written, untrusted: ${cell(verdict.summary)}`,
    "",
    "| Ticket | Criterion | Result | What the agent saw |",
    "| --- | --- | --- | --- |",
  ];
  for (const t of verdict.tickets) {
    for (const c of t.criteria) {
      lines.push(
        `| ${cell(t.key)} | ${cell(c.criterion)} | ${RESULT_TEXT[c.result]} | ${seen(c)} |`,
      );
    }
  }
  const tab = previewArtifactsUrl(logUrl, pr);
  if (shots && tab) {
    lines.push(
      "",
      `Screenshots: \`preview-check\` on the PR's [Artifacts tab](${tab}), published when the task ends; also in ${where}.`,
    );
  } else if (shots) lines.push("", `Screenshots are in the task's artifacts: ${where}.`);
  return lines.join("\n");
}

/** The PR's table, markers included. Pure: the same input always renders the same text. */
export function renderPreviewTable(input: PreviewResultsInput): string {
  return [PREVIEW_TABLE_START, renderPreviewResults(input), PREVIEW_TABLE_END].join("\n");
}

/**
 * `body` with `table` in it: an existing table (any version) replaced in place, else appended;
 * text outside the markers is left as it was, but for an orphan start marker, which is dropped. Null when the result would be too long for GitHub.
 */
export function withPreviewTable(body: string, table: string): string | null {
  let rest = body;
  let start = rest.indexOf(START_PREFIX);
  let end = start >= 0 ? rest.indexOf(PREVIEW_TABLE_END, start) : -1;
  // An edit removed the end marker: drop the orphan start marker alone, so no later write can
  // pair it with another table's end and take the text between them.
  while (start >= 0 && end < 0) {
    const close = rest.indexOf("-->", start);
    rest = rest.slice(0, start) + (close >= 0 ? rest.slice(close + 3) : "");
    start = rest.indexOf(START_PREFIX);
    end = start >= 0 ? rest.indexOf(PREVIEW_TABLE_END, start) : -1;
  }
  const next =
    end >= 0
      ? rest.slice(0, start) + table + rest.slice(end + PREVIEW_TABLE_END.length)
      : rest.trim()
        ? `${rest.trimEnd()}\n\n${table}\n`
        : `${table}\n`;
  return next.length > PR_BODY_MAX ? null : next;
}

/** Each criterion's result, in order: two verdicts with the same key say the same thing. */
export function previewResultsKey(verdict: StoredPreviewVerdict): string {
  return verdict.tickets
    .flatMap((t) => t.criteria.map((c) => `${t.key}\u0000${c.criterion}\u0000${c.result}`))
    .join("\n");
}
