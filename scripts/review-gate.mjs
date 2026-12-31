#!/usr/bin/env node
// Review gate for the PR review agents (ADR-0025, ADR-0026, ADR-0030, ADR-0037): turns an
// agent's structured findings into a pass/fail decision and the sticky PR comment. Findings
// come from an agent that read untrusted PR content, so every field is sanitized before it
// reaches the comment. One config per role; the plumbing is shared.
//
// Env: ROLE (security | adversarial), MODE (review | carried | skipped | unavailable | fork),
// ACCEPTED ("true" when the role's override label is on the PR), FINDINGS (the agent's JSON),
// REASON (why the agent didn't run), SHA, EXECUTION_FILE (the action's message log; its result
// message gives usage), PREVIOUS_FILE and CARRIED_FROM (carried mode: the previous comment and
// the SHA it reviewed, ADR-0140). Writes the comment body to the path in argv[2]; exit code 1
// means the check fails.
//
// Modes (ADR-0140): `skipped` is a skip by design (docs-only, draft, Dependabot) and passes;
// `unavailable` means the review should have run and didn't (no token, agent failure, a base-branch
// merge that changed the PR), and fails unless Andy adds the override label. `deferred` (AI-982,
// ADR-0481): the control App added `review-deferred` after filing this head's leftover findings as
// follow-up tickets; DEFERRAL_FILE holds its comment naming them. It passes only should-fix and
// question findings, at most MAX_DEFERRED, never a blocker.
//
// Platform findings (AI-684, ADR-0562): in a managed repo, PLATFORM_MANIFEST (the pinned baseline's
// manifest) and CHANGED_FILES (the PR's changed paths) mark findings on platform-managed files the
// PR didn't change. They are listed apart, never count toward the verdict, and go to project AI.
//
// New packages (AI-1440): PACKAGES_FILE (review-packages.mjs, security only) says which packages the
// PR adds were looked up. The comment gets a line about them and a hidden marker naming the added
// direct dependencies that were; a carried verdict keeps both. Go modules (AI-1475) get their own
// line and marker, after the npm ones.
//
// Wider access (AI-1506, ADR-0748): a security review says whether the PR gives anyone more access.
// The comment says it in a line and in a hidden marker after the ones above; the merge check reads
// the marker and leaves a PR that widens access to Andy, with the reviewer's sentence saying why.
//
// Full report (AI-972, ADR-0593): a completed review also returns `report`, the whole report that
// scripts/review-report.mjs publishes as a pull request artifact; main() writes it to REPORT_FILE.
// The comment keeps the verdict, the findings that fail the check, a link line (REPORT_LINK until
// published) and the rest folded in <details>. Every finding row stays in the comment: fix runs,
// deferral, the next incremental review and Needs-you notes read the table.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { passingVerdict, reviewedSha } from "./review-carry.mjs";
import { goModulesMarker } from "./review-go-modules.mjs";
import { packagesLine, packagesMarker, readResult } from "./review-packages.mjs";
import { isPlatformFinding, readPlatformContext } from "./review-platform.mjs";
import { buildReport, REPORT_LINK } from "./review-report.mjs";

export const ROLES = {
  security: {
    marker: "<!-- security-review -->",
    title: "Security review",
    label: "security-accepted",
    severities: ["critical", "high", "medium", "low", "info"],
    blocking: ["critical", "high"],
    blockingName: "high/critical",
    detail: { field: "description", heading: "Why" },
    procedure: "platform/procedures/security-review.md",
  },
  adversarial: {
    marker: "<!-- adversarial-review -->",
    title: "Adversarial review",
    label: "review-accepted",
    severities: ["blocker", "should-fix", "question"],
    // Should-fix fails too, so a passing check means a clean PR for the merge verdict (ADR-0134).
    blocking: ["blocker", "should-fix"],
    blockingName: "blocker or should-fix",
    // AI-982 (ADR-0481): findings the platform may move to follow-up tickets (`deferred` mode).
    deferrable: ["should-fix", "question"],
    detail: { field: "scenario", heading: "Failing scenario" },
    procedure: "platform/procedures/adversarial-review.md",
  },
};

/**
 * The fixed finding categories (`kind`) both review schemas list (ADR-0097). Stored findings are
 * grouped by kind; a kind on 3+ PRs becomes a proposed rule. A test keeps the schemas in step.
 */
export const FINDING_KINDS = [
  "logic-error",
  "edge-case",
  "missing-test",
  "missing-docs",
  "contract-drift",
  "spec-gap",
  "unbounded",
  "injection",
  "authz",
  "secret-exposure",
  "unsafe-workflow",
  "dependency",
  "concurrency",
  "other",
];

/** Kept for callers of the M1.10 gate. */
export const MARKER = ROLES.security.marker;
export const LABEL = ROLES.security.label;
export const SEVERITIES = ROLES.security.severities;

/**
 * Findings one head may defer (AI-982); `MAX_DEFERRED_FINDINGS` in packages/contracts says the same
 * (a test keeps them in step).
 */
export const MAX_DEFERRED = 3;
/** The label only the control App adds after filing the follow-up tickets (ADR-0481). */
export const DEFERRAL_LABEL = "review-deferred";

/** Hidden marker with the PR head this comment reviewed; the next run diffs from it. */
export const reviewedShaMarker = (sha) => `<!-- reviewed-sha: ${sha} -->`;

const MAX_FIELD = 500;

/** Makes agent-written text safe for a Markdown table cell: no HTML, mentions, pipes or newlines. */
export function sanitize(value) {
  const text = String(value ?? "")
    .replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;"))
    .replace(/@/g, "@​")
    .replace(/[\\|]/g, "\\$&")
    .replace(/\s*\r?\n\s*/g, " ")
    .trim();
  return text.length > MAX_FIELD ? `${text.slice(0, MAX_FIELD)}…` : text;
}

/** The security review's answer on access, or null when it gave none: the merge check then waits. */
function parseAccess(access) {
  if (typeof access?.wider !== "boolean") return null;
  return { wider: access.wider, why: typeof access.why === "string" ? access.why : "" };
}

/** At most this much of the sentence: a board card shows it. */
const MAX_WHY = 200;
const accessWhy = ({ why }) =>
  sanitize(why).slice(0, MAX_WHY).trim() || "the review didn't say how";

/** Hidden marker the merge check reads (`reviewedAccess` in packages/domain), or "". */
export const accessMarker = (access) => {
  if (!access) return "";
  return access.wider ? `<!-- access-wider: ${accessWhy(access)} -->` : "<!-- access: same -->";
};

const accessLine = (access) =>
  access?.wider ? `**Gives more access than before:** ${accessWhy(access)}` : "";

/** Parses the agent's JSON; returns null when it is missing or not the expected shape. */
export function parseFindings(raw, role = ROLES.security) {
  let data;
  try {
    data = JSON.parse(raw ?? "");
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || !Array.isArray(data.findings)) return null;
  const findings = data.findings.filter(
    (f) => typeof f === "object" && f !== null && role.severities.includes(f.severity),
  );
  if (findings.length !== data.findings.length) return null;
  const resolved = Array.isArray(data.resolved)
    ? data.resolved.filter((r) => typeof r === "string")
    : [];
  const summary = typeof data.summary === "string" ? data.summary : "";
  return { summary, findings, resolved, access: parseAccess(data.access) };
}

/** One line of run usage from the action's execution file messages, or "" when absent. */
export function usageLine(messages) {
  const result = Array.isArray(messages) ? messages.findLast((m) => m?.type === "result") : null;
  if (!result) return "";
  const parts = [];
  if (Number.isFinite(result.num_turns)) parts.push(`${result.num_turns} turns`);
  const { input_tokens: input, output_tokens: output } = result.usage ?? {};
  const cached =
    (result.usage?.cache_read_input_tokens ?? 0) + (result.usage?.cache_creation_input_tokens ?? 0);
  if (Number.isFinite(input) && Number.isFinite(output)) {
    parts.push(
      `${(input + cached).toLocaleString("en-US")} input / ${output.toLocaleString("en-US")} output tokens`,
    );
  }
  if (Number.isFinite(result.total_cost_usd)) {
    parts.push(
      `≈ $${result.total_cost_usd.toFixed(2)} API-equivalent (estimate; uses subscription quota, not billed)`,
    );
  }
  return parts.length > 0 ? `Usage: ${parts.join(", ")}.` : "";
}

function findingsTable(findings, role, severityCell = (s) => s) {
  const sorted = [...findings].sort(
    (a, b) => role.severities.indexOf(a.severity) - role.severities.indexOf(b.severity),
  );
  const rows = sorted.map((f) => {
    const where = f.file
      ? `\`${sanitize(f.file)}${f.line ? `:${Number(f.line) || ""}` : ""}\``
      : "";
    return `| ${severityCell(f.severity)} | ${sanitize(f.title)} | ${where} | ${sanitize(f[role.detail.field])} | ${sanitize(f.recommendation)} |`;
  });
  return [
    `| Severity | Finding | Where | ${role.detail.heading} | Fix |`,
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

/** Severities of the findings table rows in a sticky review comment, in order. */
export function tableSeverities(body, role) {
  const out = [];
  for (const line of String(body ?? "").split("\n")) {
    const m = /^\|\s*([a-z-]+)\s*\|/.exec(line.trim());
    if (m && role.severities.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * Deferred mode (AI-982, ADR-0481): passes when the previous verdict on this head failed only on
 * deferrable findings (at most MAX_DEFERRED, at least one should-fix) and the App's comment for
 * this head names a ticket per finding. Otherwise the check stays failed. Never clears a blocker.
 */
/** A deferral run's own trailing note, so a second run doesn't stack them. */
const DEFERRAL_NOTE = /\n\n<sub>(Deferral refused|Passed with `review-deferred`)[^\n]*<\/sub>$/;

function deferredVerdict(role, previous, deferral, sha) {
  const head = `${role.marker}\n`;
  const refuse = (why) => ({
    pass: false,
    body: `${previous ? previous.trimEnd().replace(DEFERRAL_NOTE, "") : `${head}### ❌ ${role.title}: not reviewed`}\n\n<sub>Deferral refused: ${why}. The check stays failed.</sub>`,
  });
  if (!role.deferrable) return refuse(`${role.title} findings can't be deferred`);
  if (!previous || reviewedSha(previous) !== sha) return refuse("no verdict on this commit");
  if (!/^### (❌|⚠️) /m.test(previous) || /^### ❌ .*: not reviewed/m.test(previous)) {
    return refuse("no failed verdict on this commit");
  }
  const severities = tableSeverities(previous, role);
  if (severities.some((s) => !role.deferrable.includes(s))) return refuse("a blocker is open");
  if (!severities.includes("should-fix")) return refuse("no should-fix finding");
  if (severities.length > MAX_DEFERRED) return refuse(`more than ${MAX_DEFERRED} findings`);
  // Only the newest deferral comment counts (the finish step reads one; this holds if it read more).
  const all = String(deferral ?? "");
  const text = all.slice(Math.max(0, all.lastIndexOf("<!-- review-deferred -->")));
  if (!text.includes(`<!-- deferred-sha: ${sha} -->`)) {
    return refuse("no deferral comment for this commit");
  }
  const keys = [
    ...new Set(
      text
        .split("\n")
        .filter((l) => l.startsWith("- "))
        .map((l) => /\b([A-Z][A-Z0-9]{0,9}-\d+)\b/.exec(l)?.[1])
        .filter(Boolean),
    ),
  ];
  if (keys.length < severities.length) return refuse("fewer follow-up tickets than findings");
  const verdict = `### ⚠️ ${role.title}: ${severities.length} finding${severities.length === 1 ? "" : "s"} moved to follow-up tickets ${keys.map(sanitize).join(", ")}`;
  const body = previous
    .replace(/^### (❌|⚠️) .*$/m, verdict)
    .trimEnd()
    .replace(DEFERRAL_NOTE, "");
  return {
    pass: true,
    body: `${body}\n\n<sub>Passed with \`${DEFERRAL_LABEL}\`: the control App filed these findings as tickets after the PR's review fix tasks ran out (ADR-0481). The next push removes the label.</sub>`,
  };
}

/** Decides whether the check passes and builds the PR comment. */
export function evaluate({
  role: roleKey = "security",
  mode,
  accepted,
  findings: raw,
  reason,
  sha,
  usage = "",
  previous = "",
  carriedFrom = "",
  deferral = "",
  platform = null,
  packages = null,
}) {
  const role = ROLES[roleKey];
  if (!role) throw new Error(`unknown review role: ${roleKey}`);
  const safeSha = sanitize(sha) || "unknown";
  const footer = `\n\n<sub>${usage ? `${usage} ` : ""}Commit ${safeSha}. Rules: \`${role.procedure}\`. Override: Andy adds the \`${role.label}\` label and writes why in the PR; it is removed on the next push.</sub>`;
  // Only a completed review records its SHA: the next run reviews incrementally from it, so a
  // neutral or fork comment must not, or the unreviewed commits would be skipped.
  const head = `${role.marker}\n`;

  if (mode === "deferred") {
    return deferredVerdict(role, previous, deferral, safeSha);
  }

  if (mode === "fork") {
    return {
      pass: accepted,
      body: `${head}### ${role.title}: not run (fork PR)\n\nForks get no secrets and the agent never runs on them. Andy reviews by hand; \`${role.label}\` passes the check.${footer}`,
    };
  }

  if (mode === "skipped") {
    return {
      pass: true,
      body: `${head}### ⏭️ ${role.title}: skipped\n\nNot run by design: ${sanitize(reason) || "unknown reason"}. The check passes; read the diff yourself.${footer}`,
    };
  }

  if (mode === "carried") {
    if (passingVerdict(previous, carriedFrom)) {
      const note = `\n\n<sub>Carried forward from ${sanitize(carriedFrom)} to ${safeSha}: the App merged the base branch and the PR's own diff is unchanged (ADR-0140).</sub>`;
      return {
        pass: true,
        body: `${previous.replace(reviewedShaMarker(carriedFrom), reviewedShaMarker(safeSha)).trimEnd()}${note}`,
      };
    }
    mode = "unavailable";
    reason = "the earlier verdict to carry forward is missing or did not pass";
  }

  const parsed = mode === "review" ? parseFindings(raw, role) : null;
  if (parsed === null) {
    const why = mode === "review" ? "the agent returned no valid findings" : sanitize(reason);
    const outcome = accepted
      ? `The check passes: Andy added \`${role.label}\`.`
      : `The check fails until a review runs on this head, or Andy adds \`${role.label}\`.`;
    return {
      pass: accepted,
      body: `${head}### ❌ ${role.title}: not reviewed\n\nThe agent didn't run: ${why || "unknown reason"}. ${outcome}${footer}`,
    };
  }

  // AI-684 (ADR-0562): findings on platform files this PR didn't change never hold it.
  const onPlatform = parsed.findings.filter((f) => isPlatformFinding(f, platform));
  const own = parsed.findings.filter((f) => !isPlatformFinding(f, platform));
  const blocking = own.filter((f) => role.blocking.includes(f.severity));
  const counts = role.severities
    .map((s) => `${s} ${own.filter((f) => f.severity === s).length}`)
    .join(" · ");
  let verdict;
  if (blocking.length === 0) verdict = `✅ ${role.title}: no ${role.blockingName} findings`;
  else if (accepted)
    verdict = `⚠️ ${role.title}: ${blocking.length} ${role.blockingName}, accepted by \`${role.label}\``;
  else
    verdict = `❌ ${role.title}: ${blocking.length} ${role.blockingName} — fix or ask Andy for \`${role.label}\``;

  return reviewedVerdict({
    role,
    parsed,
    own,
    onPlatform,
    blocking,
    verdict,
    counts,
    safeSha,
    usage,
    accepted,
    head,
    packages,
  });
}

/** A completed review's comment (verdict, failing rows shown, the rest folded) and full report. */
function reviewedVerdict({
  role,
  parsed,
  own,
  onPlatform,
  blocking,
  verdict,
  counts,
  safeSha,
  usage,
  accepted,
  head,
  packages,
}) {
  const sortBySeverity = (list) =>
    [...list].sort(
      (a, b) => role.severities.indexOf(a.severity) - role.severities.indexOf(b.severity),
    );
  const others = own.filter((f) => !role.blocking.includes(f.severity));
  // Rows stay in severity order across both tables, so the comment's first rows are the worst.
  const fold = (heading, inner) =>
    `\n\n<details><summary>${heading}</summary>\n\n${inner}\n\n</details>`;
  const table = blocking.length > 0 ? `\n\n${findingsTable(blocking, role)}` : "";
  const otherTable =
    others.length > 0
      ? fold(
          `${blocking.length > 0 ? "Other" : "All"} findings (${others.length}): these don't fail the check`,
          findingsTable(others, role),
        )
      : "";
  // The severity cell reads "platform <severity>", so `tableSeverities` never counts these rows.
  const platformTable =
    onPlatform.length > 0
      ? fold(
          `Platform findings (${onPlatform.length}): these don't hold this PR`,
          `**Platform findings (${onPlatform.length})**: on platform-managed files this PR didn't change. They don't hold this PR; the control plane sends them to project AI as platform feedback (ADR-0562).\n\n${findingsTable(onPlatform, role, (s) => `platform ${s}`)}`,
        )
      : "";
  const resolved =
    parsed.resolved.length > 0
      ? fold(
          `Resolved since the last review (${parsed.resolved.length})`,
          `**Resolved since the last review:**\n${parsed.resolved.map((r) => `- ${sanitize(r)}`).join("\n")}`,
        )
      : "";
  // Usage and the summary live in the full report; the footer keeps the commit and the override.
  const shortFooter = `\n\n<sub>Commit ${safeSha}. Rules: \`${role.procedure}\`. Override: Andy adds the \`${role.label}\` label and writes why in the PR; it is removed on the next push.</sub>`;
  const access = role === ROLES.security ? parsed.access : null;
  const markers = [
    reviewedShaMarker(safeSha),
    packagesMarker(packages),
    goModulesMarker(packages?.go),
    accessMarker(access),
  ].filter(Boolean);
  const added = [
    accessLine(access),
    packagesLine(packages),
    packagesLine(packages?.go, "Go modules"),
  ].filter(Boolean);
  return {
    pass: blocking.length === 0 || accepted,
    body: `${head}${markers.join("\n")}\n### ${verdict}\n\n${counts}\n\n${added.map((line) => `${line}\n\n`).join("")}${REPORT_LINK}${table}${otherTable}${platformTable}${resolved}${shortFooter}`,
    report: buildReport({
      role,
      verdict,
      sha: safeSha,
      summary: parsed.summary,
      own: sortBySeverity(own),
      onPlatform: sortBySeverity(onPlatform),
      resolved: parsed.resolved,
      usage,
    }),
  };
}

function readExecutionFile(path) {
  if (!path) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function readText(path) {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Writes the comment, and the full report when there is one and REPORT_FILE names a file. */
export function writeOutputs(result, { commentFile, reportFile }) {
  writeFileSync(commentFile, result.body);
  if (reportFile && result.report) writeFileSync(reportFile, result.report);
}

function main() {
  const result = evaluate({
    role: process.env.ROLE,
    mode: process.env.MODE,
    accepted: process.env.ACCEPTED === "true",
    findings: process.env.FINDINGS,
    reason: process.env.REASON,
    sha: process.env.SHA,
    usage: usageLine(readExecutionFile(process.env.EXECUTION_FILE)),
    previous: readText(process.env.PREVIOUS_FILE),
    carriedFrom: process.env.CARRIED_FROM ?? "",
    deferral: readText(process.env.DEFERRAL_FILE),
    platform: readPlatformContext({
      manifestFile: process.env.PLATFORM_MANIFEST,
      changedFile: process.env.CHANGED_FILES,
      repo: process.env.GITHUB_REPOSITORY,
    }),
    packages: readResult(process.env.PACKAGES_FILE),
  });
  writeOutputs(result, { commentFile: process.argv[2], reportFile: process.env.REPORT_FILE });
  process.stdout.write(`${result.body}\n`);
  return result.pass ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
