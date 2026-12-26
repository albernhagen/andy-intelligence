#!/usr/bin/env node
// Full review report as a pull request artifact (AI-972, ADR-0593; publish probed in AI-970,
// ADR-0398). The review gate (review-gate.mjs) keeps the sticky PR comment short: verdict, the
// findings that fail the check, the rest folded away, and a link. This file builds the full
// report (every finding with its whole text, the summary, platform findings, resolved findings,
// usage) and publishes it as the PR's `adversarial-review` or `security-review` artifact, tied to
// the reviewed commit, so each reviewed head keeps its own report.
//
// Agent-written text is untrusted (the reviewer read the PR): every field is escaped (no HTML,
// no mentions, no code fences that swallow the page) and capped, and the body is capped below
// the size GitHub accepted in the AI-970 probe.
//
// CLI: `node scripts/review-report.mjs publish <report.md> <comment.md>`, env GH_REPO, PR, SHA,
// ROLE. Publishes the report and puts the link (or why there is none) in the comment where the
// gate left REPORT_LINK. Never fails the review: a refused publish is a line in the comment.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Where the gate leaves room for the report link in the comment; replaced by `publish`. */
export const REPORT_LINK = "<!-- review-report-link -->";

/** Longest single field in the report (the comment caps each at 500). */
export const MAX_REPORT_FIELD = 20_000;
/** Largest report body: GitHub took 3 MB in the AI-970 probe and refused 6 MB. */
export const MAX_REPORT_BYTES = 1_000_000;

/** The artifact name per role. */
export const artifactName = (role) => `${role}-review`;

/** The PR's Artifacts tab (GitHub preview; only users with the preview see it). */
export const artifactsUrl = (repo, pr) => `https://github.com/${repo}/pull/${pr}/artifacts`;

/**
 * Makes agent-written text safe for a Markdown block: no HTML, no mentions, no fences or
 * headings that would rework the page. Newlines stay; the field is capped.
 */
export function sanitizeBlock(value) {
  const text = String(value ?? "")
    // Backslashes first, so `\[` can't turn the bracket escape below back into a live bracket.
    .replace(/\\/g, "\\\\")
    .replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"))
    .replace(/@/g, "@​")
    .replace(/`{3,}|~{3,}/g, (run) => run.replace(/./g, "\\$&"))
    .replace(/^(\s*)#/gm, "$1\\#")
    // No links, images or autolinks (security review on PR 1172): brackets escaped, URLs broken.
    .replace(/[[\]]/g, "\\$&")
    .replace(/:\/\//g, ":/\u200b/")
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\u200b.`)
    .replace(/\r\n?/g, "\n")
    .trim();
  return text.length > MAX_REPORT_FIELD ? `${text.slice(0, MAX_REPORT_FIELD)}…` : text;
}

/** One line of safe text (titles, paths). */
const inline = (value) => sanitizeBlock(value).replace(/\s*\n\s*/g, " ");

function findingSection(f, i, role, prefix = "") {
  const where = f.file ? `\`${inline(f.file)}${f.line ? `:${Number(f.line) || ""}` : ""}\`` : "";
  const meta = [
    `**Severity:** ${prefix}${inline(f.severity)}`,
    f.kind ? `**Kind:** ${inline(f.kind)}` : "",
    where ? `**Where:** ${where}` : "",
  ].filter(Boolean);
  return [
    `### ${i + 1}. ${inline(f.title) || "(no title)"}`,
    meta.join(" · "),
    `**${role.detail.heading}:**\n\n${sanitizeBlock(f[role.detail.field]) || "(none given)"}`,
    `**Fix:**\n\n${sanitizeBlock(f.recommendation) || "(none given)"}`,
  ].join("\n\n");
}

/**
 * The full report for a completed review. `own` and `onPlatform` are the gate's split of the
 * findings, each sorted by severity; `verdict` is the comment's heading line.
 */
export function buildReport({ role, verdict, sha, summary, own, onPlatform, resolved, usage }) {
  const parts = [
    `# ${role.title} of ${inline(sha).slice(0, 12) || "unknown commit"}`,
    `**${verdict}**`,
    `Commit \`${inline(sha)}\`. Rules: \`${role.procedure}\`.`,
  ];
  if (summary) parts.push(`## Summary\n\n${sanitizeBlock(summary)}`);
  parts.push(
    own.length > 0
      ? `## Findings (${own.length})\n\n${own.map((f, i) => findingSection(f, i, role)).join("\n\n")}`
      : "## Findings\n\nNone.",
  );
  if (onPlatform.length > 0) {
    parts.push(
      `## Platform findings (${onPlatform.length})\n\nOn platform-managed files this PR didn't change. They don't hold this PR; the control plane sends them to project AI as platform feedback (ADR-0562).\n\n${onPlatform
        .map((f, i) => findingSection(f, i, role, "platform "))
        .join("\n\n")}`,
    );
  }
  if (resolved.length > 0) {
    parts.push(
      `## Resolved since the last review (${resolved.length})\n\n${resolved.map((r) => `- ${inline(r)}`).join("\n")}`,
    );
  }
  if (usage) parts.push(`<sub>${inline(usage)}</sub>`);
  let body = `${parts.join("\n\n")}\n`;
  if (Buffer.byteLength(body) > MAX_REPORT_BYTES) {
    const note = "\n\n…the report was cut at 1 MB; the PR comment lists every finding.\n";
    body =
      Buffer.from(body)
        .subarray(0, MAX_REPORT_BYTES - 200)
        .toString("utf8") + note;
  }
  return body;
}

/** The comment line for a published report, or for one that wasn't. */
export function linkLine({ repo, pr, role, sha, error }) {
  if (error) {
    return `<sub>Full report not published (${inline(error).slice(0, 200)}); every finding is in this comment.</sub>`;
  }
  return `Full report: \`${artifactName(role)}\` for ${inline(sha).slice(0, 7)} on the PR's [Artifacts tab](${artifactsUrl(repo, pr)}).`;
}

/**
 * Publishes `report` as the role's artifact tied to `sha`, then returns `comment` with the link
 * line in place of REPORT_LINK. `put(path, fields)` calls the API; a throw becomes the line's
 * reason. A comment with no REPORT_LINK (no completed review) is returned unchanged, unpublished.
 */
export function publishReport({ repo, pr, role, sha, report, comment, put }) {
  if (!comment.includes(REPORT_LINK)) return { comment, published: false };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^\d{1,9}$/.test(String(pr ?? ""))) {
    return {
      comment: comment.replace(REPORT_LINK, linkLine({ error: "no PR to publish to" })),
      published: false,
    };
  }
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) {
    return {
      comment: comment.replace(REPORT_LINK, linkLine({ error: "no reviewed commit" })),
      published: false,
    };
  }
  try {
    put(`repos/${repo}/pulls/${pr}/artifacts/${artifactName(role)}`, {
      type: "generic",
      commit_oid: sha,
      body: report,
    });
    return {
      comment: comment.replace(REPORT_LINK, linkLine({ repo, pr, role, sha })),
      published: true,
    };
  } catch (err) {
    const why = String(err?.stderr || err?.message || err).trim() || "GitHub refused it";
    return { comment: comment.replace(REPORT_LINK, linkLine({ error: why })), published: false };
  }
}

/** `put` through the gh CLI: the body is read from `file`, so no size limit on the command line. */
export const ghPut =
  (run = execFileSync) =>
  (path, { type, commit_oid }, file) =>
    run(
      "gh",
      [
        "api",
        "-X",
        "PUT",
        path,
        "-f",
        `type=${type}`,
        "-f",
        `commit_oid=${commit_oid}`,
        "-F",
        `body=@${file}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 },
    );

/**
 * The CLI's work: publishes `reportFile` for ROLE and rewrites `commentFile` with the link line.
 * Returns the line to print. Throws on a bad role (exit 2).
 */
export function publishFiles({ reportFile, commentFile, env, put }) {
  const role = env.ROLE ?? "";
  if (!["adversarial", "security"].includes(role)) throw new Error(`unknown review role: ${role}`);
  let report = "";
  try {
    report = readFileSync(reportFile, "utf8");
  } catch {
    // No report: the line says so below.
  }
  const comment = readFileSync(commentFile, "utf8");
  const result = report
    ? publishReport({
        repo: env.GH_REPO,
        pr: env.PR,
        role,
        sha: env.SHA,
        report,
        comment,
        put: (path, fields) => put(path, fields, reportFile),
      })
    : {
        comment: comment.replace(REPORT_LINK, linkLine({ error: "the gate wrote no report" })),
        published: false,
      };
  writeFileSync(commentFile, result.comment);
  return result.published
    ? `Published ${artifactName(role)} for ${env.SHA}.`
    : `::warning title=${role}-review::Full report not published; the comment says why.`;
}

function main() {
  const [command, reportFile, commentFile] = process.argv.slice(2);
  if (command !== "publish" || !reportFile || !commentFile) {
    process.stderr.write("usage: review-report.mjs publish <report.md> <comment.md>\n");
    return 2;
  }
  try {
    const line = publishFiles({ reportFile, commentFile, env: process.env, put: ghPut() });
    process.stdout.write(`${line}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
