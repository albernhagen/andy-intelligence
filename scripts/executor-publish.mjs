#!/usr/bin/env node
// Executor publish (ADR-0063): the build run's `publish` job runs this from the platform's own
// checkout (never the project's). In the project checkout at the agent's base commit it applies
// the agent's patch, refuses the profile's denied paths (kept paths go on a PR only Andy merges,
// AI-873), commits, gets the run's one repo token, pushes
// `agent/<KEY>/<run>` and opens the PR. The patch, the agent's report and the ticket title are
// untrusted: they go to git and GitHub only as arguments, files or JSON bodies, never through a
// shell, and are never printed. The token is masked, kept in memory and passed to git through
// GIT_CONFIG_* env (not argv).
//
// Usage: executor-publish.mjs publish | sync | install-drift | drop-placeholders
//   install-drift (sync merge step): NUL-separated paths on stdin; prints the install inputs among them.
//   drop-placeholders (agent job, before the change is collected): env WORKSPACE, MANIFEST.
//   sync (AI-72, ADR-0083; checkout at the PR head with history): env PATCH (may be absent),
//   PROFILE, CODEOWNERS, RUN_ID, BRANCH, REPO, HEAD_SHA, MAIN_SHA, MERGE_TREE, CONTROL_PLANE_URL,
//   the two ACTIONS_ID_TOKEN_* variables, RUNNER_TEMP, GITHUB_OUTPUT. Writes outputs `branch`,
//   `head_sha` and `tooling_files` (JSON array).
//   sync, fix and publish also take DELETED: the NUL-separated paths the agent deleted (AI-652).
//   publish env: PATCH, PROFILE, CODEOWNERS (path or empty), RUN_ID, BRANCH, REPO, BASE (the PR's
//   target: DEFAULT_BRANCH), DEFAULT_BRANCH, PROJECT_ID,
//   TICKET_KEY, TICKET_TITLE, MODEL, REPORT (the agent's report JSON), CONTROL_PLANE_URL,
//   ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, GITHUB_OUTPUT.
//   Writes outputs `branch`, `tooling_files` (JSON array) and, when a PR opened, `pull_request`.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codeownersPatterns } from "./executor-profile.mjs";

/** Caps on one build run's change (ADR-0028). */
export const MAX_CHANGED_FILES = 200;
/** GitHub rejects descriptions over 65,536 characters. */
export const MAX_BODY = 60000;
/** Kept files named in the PR body (AI-873); the rest are counted. */
export const MAX_KEPT_LISTED = 50;

/**
 * Protected path globs (repo-relative): every any-depth Edit deny of the profile (rules like Edit of //, two stars, /x), and every
 * pattern CODEOWNERS lists (the kept paths, ADR-0124); a catch-all `*` line, if a repo still has
 * one, is skipped, since it would protect every file.
 */
export function protectedGlobs(profile, codeowners) {
  return [...new Set([...deniedGlobs(profile), ...keptGlobs(codeowners)])];
}

/**
 * The profile's any-depth Edit denies as globs: refused at every publish, kept or not (AI-873).
 */
export function deniedGlobs(profile) {
  return profile.settings.permissions.deny
    .map((rule) => /^Edit\(\/\/\*\*\/(.+)\)$/.exec(rule)?.[1])
    .filter((p) => p !== undefined)
    .map((p) => `**/${p}`);
}

/** Globs for every pattern CODEOWNERS lists (the kept paths, ADR-0124), but a catch-all `*`. */
export function keptGlobs(codeowners) {
  return codeownersPatterns(codeowners)
    .filter((p) => !["*", "/*", "**", "/**"].includes(p))
    .flatMap((p) => {
      const dir = p.endsWith("/");
      const body = p.replace(/^\/+|\/+$/g, "");
      const anchored = p.replace(/\/+$/, "").includes("/");
      const glob = anchored ? body : `**/${body}`;
      return dir || glob.endsWith("/**")
        ? [`${glob.replace(/\/\*\*$/, "")}/**`]
        : [glob, `${glob}/**`];
    });
}

/**
 * The changed paths CODEOWNERS keeps (AI-873, ADR-0413). A build publishes them, once the
 * profile's denies have passed, on a PR only Andy merges: the gate holds any PR with a kept path.
 */
export function keptChanges(entries, codeowners) {
  const patterns = keptGlobs(codeowners).map(globToRegExp);
  return entries.map((e) => e.path).filter((p) => patterns.some((re) => re.test(p)));
}

/** A gitignore-style glob as a regex over repo-relative paths: double-star slash = any dirs, `*` within one. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (glob.startsWith("**/", i)) {
      re += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("**", i)) {
      re += ".*";
      i += 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Entries of `git diff --raw -z --no-renames`: { srcMode, dstMode, status, path }. */
export function parseRaw(text) {
  const parts = text.split("\0").filter((p) => p !== "");
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [srcMode, dstMode, , , status] = parts[i].replace(/^:/, "").split(" ");
    entries.push({ srcMode, dstMode, status, path: parts[i + 1] });
  }
  return entries;
}

/** Reasons the change can't be pushed; empty when it can. */
export function checkChange(entries, globs) {
  const reasons = [];
  if (entries.length === 0) reasons.push("the change is empty");
  if (entries.length > MAX_CHANGED_FILES) {
    reasons.push(
      `${entries.length} files changed; the cap is ${MAX_CHANGED_FILES}. Split the ticket so each part changes fewer files (or leave out generated and bulk-moved files).`,
    );
  }
  const patterns = globs.map((g) => [g, globToRegExp(g)]);
  for (const e of entries) {
    if (e.dstMode === "120000" || e.srcMode === "120000") reasons.push(`${e.path}: a symlink`);
    if (e.dstMode === "160000" || e.srcMode === "160000") reasons.push(`${e.path}: a submodule`);
    const hit = patterns.find(([, re]) => re.test(e.path));
    if (hit) {
      reasons.push(
        `${e.path}: protected (${hit[0]}); an agent build can't change it, so the ticket must leave it out or Andy makes that change by hand`,
      );
    }
  }
  return reasons;
}

/** Zero-width space: breaks @-mentions and code fences without changing how text reads. */
const ZWSP = "\u200b";

/** Untrusted text made safe to paste into markdown: no @-mentions, no fence breaks. */
export function neutralize(text) {
  return String(text)
    .replace(/@(?=[A-Za-z0-9])/g, `@${ZWSP}`)
    .replace(/`{3,}|~{3,}/g, (m) => m.split("").join(ZWSP));
}

const list = (items) =>
  items.length === 0 ? "None." : items.map((i) => `- ${neutralize(i)}`).join("\n");

/**
 * Tooling and dependency files: they run in CI and on Andy's machine when he checks out the
 * branch. Allowed, but flagged on the PR and the Run. The gate treats them as protected paths and
 * keeps its own copy (`TOOLING_GLOBS` in packages/domain/src/gate.ts): a test holds the two equal.
 */
export const TOOLING_GLOBS = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/pnpm-workspace.yaml",
  "**/lefthook.yml",
  "**/.lefthook.yml",
  "**/.gitattributes",
  "**/.nvmrc",
  "**/.node-version",
  "**/tsconfig*.json",
  "**/*.config.{js,cjs,mjs,ts,cts,mts,json}",
  "**/.prettierrc*",
  "**/.eslintrc*",
  "**/Makefile",
  "**/Dockerfile",
];

/** The changed paths that are tooling or dependency files. */
export function toolingFiles(entries) {
  const patterns = TOOLING_GLOBS.flatMap(expandBraces).map(globToRegExp);
  return entries.map((e) => e.path).filter((p) => patterns.some((re) => re.test(p)));
}

function expandBraces(glob) {
  const m = /^(.*)\{([^}]+)\}(.*)$/.exec(glob);
  return m ? m[2].split(",").map((alt) => `${m[1]}${alt}${m[3]}`) : [glob];
}

/**
 * Files the dependency install (outside the sandbox) and the toolchain setup read (AI-72). A sync
 * run installs from the merged tree, so these must be exactly as on the default branch: then the
 * install sees only files a person merged, as a build run's does. Repo-relative globs.
 */
export const INSTALL_INPUT_GLOBS = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/.pnpmfile.cjs",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/.nvmrc",
  "**/.node-version",
];

/** The changed paths (vs the default branch) that the install or toolchain setup reads. */
export function installDrift(paths) {
  const patterns = INSTALL_INPUT_GLOBS.map(globToRegExp);
  return [...new Set(paths)].filter((p) => patterns.some((re) => re.test(p))).sort();
}

/**
 * Files Claude Code's sandbox write-protects in the checkout (AI-42, ADR-0071). On Linux it holds a
 * denial on a missing file by binding a 0-byte read-only placeholder there and is meant to remove
 * it afterwards; the 2026-11-06 proof left the first seven behind. The rest are the documented
 * protected files (code.claude.com/docs/en/sandboxing#protected-paths), then the profile's
 * root-anchored file denies (AI-677: executor-profile.mjs anchoredRules). Repo-relative.
 */
export const SANDBOX_PLACEHOLDERS = [
  ".gitmodules",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  "package-lock.json",
  "yarn.lock",
  ".gitconfig",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".terraform-version",
  "CODEOWNERS",
];

/**
 * The sandbox placeholders to drop before the change is collected: listed paths that are empty
 * regular files and weren't in the workspace before the agent. `stat(path)` returns
 * `{ file, size }` or null; `before` is the set of paths that existed before the agent.
 */
export function sandboxPlaceholders({ before, stat }) {
  return SANDBOX_PLACEHOLDERS.filter((path) => {
    if (before.has(path)) return false;
    const s = stat(path);
    return s !== null && s.file && s.size === 0;
  }).sort();
}

/**
 * Deletes the sandbox placeholders from the (hostile) checkout `root` and logs each one.
 * `manifest` is the NUL-separated file list taken before the agent ran; without it nothing is
 * dropped and this throws, so the step fails rather than guess. Symlinks and paths below a
 * symlinked directory are never followed or deleted.
 */
export function dropSandboxPlaceholders({ root, manifest, emit }) {
  let listed;
  try {
    listed = readFileSync(manifest, "utf8");
  } catch (err) {
    throw new Error(`No pre-agent workspace manifest at ${manifest}: ${err.message}`, {
      cause: err,
    });
  }
  const before = new Set(listed.split("\0").filter((p) => p !== ""));
  const base = realpathSync(root);
  const stat = (path) => {
    const abs = join(base, path);
    try {
      if (realpathSync(dirname(abs)) !== resolve(base, dirname(path))) return null;
      const s = lstatSync(abs);
      return { file: s.isFile(), size: s.size };
    } catch {
      return null;
    }
  };
  const dropped = sandboxPlaceholders({ before, stat });
  for (const path of dropped) {
    unlinkSync(join(base, path));
    emit(`Dropped sandbox placeholder ${path} (empty, not there before the agent).`);
  }
  return dropped;
}

const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * Whether the agent's output has the shape the description needs. The action already enforces
 * the schema; this keeps a malformed one from crashing the job after the push.
 */
function hasBuildShape(o) {
  const p = o?.plan;
  return (
    typeof o?.summary === "string" &&
    p !== null &&
    typeof p === "object" &&
    strings(p.files) &&
    strings(p.steps) &&
    strings(p.tests) &&
    typeof p.riskiestStep === "string" &&
    strings(p.rejectedAlternatives) &&
    strings(o.deviations) &&
    strings(o.failingTestFiles) &&
    Array.isArray(o.verification) &&
    o.verification.every(
      (c) =>
        typeof c?.command === "string" &&
        typeof c.passed === "boolean" &&
        typeof c.output === "string",
    )
  );
}

/** Word caps of the release-note block, as `RELEASE_NOTE_CAPS` in packages/domain/src/release-note.ts. */
export const RELEASE_NOTE_CAPS = { whatChanged: 25, howItWorks: 45, needsYou: 25 };
const RELEASE_NOTE_MAX_CHARS = 400;

/**
 * Code names (camelCase, snake_case) and the plain words that only look like one, as
 * `codeIdentifiers` in packages/domain/src/release-note.ts: the publish job's sparse checkout
 * can't import it, and a test holds the two equal.
 */
const CODE_NAME = /\b[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*|(?:_[a-z0-9]+)+)\b/g;
const PLAIN_WORDS = new Set(
  "ios ipados macos watchos tvos iphone ipad imac icloud ebay camelcase snake_case".split(" "),
);

/** The code names in `text`, each once (same result as the domain's `codeIdentifiers`). */
export function codeNames(text) {
  return [...new Set(String(text ?? "").match(CODE_NAME) ?? [])].filter(
    (w) => !PLAIN_WORDS.has(w.toLowerCase()),
  );
}

/**
 * AI-1108: splits each code name into plain words (`merge_hold` → "merge hold", `fixCap` → "fix
 * cap"), so the release-note check's no-code-names rule passes on the first run. Deterministic:
 * no second agent run.
 */
export function plainWords(text) {
  const names = new Set(codeNames(text));
  return String(text ?? "").replace(CODE_NAME, (w) =>
    names.has(w)
      ? w
          .replace(/_/g, " ")
          .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
          .toLowerCase()
      : w,
  );
}

/** One line of plain words, at most `max` of them ("…" marks a cut). */
function noteField(text, max) {
  const words = neutralize(String(text ?? ""))
    .split(/\s+/)
    .filter(Boolean);
  const line = words.length > max ? `${words.slice(0, max).join(" ")}…` : words.join(" ");
  return line.slice(0, RELEASE_NOTE_MAX_CHARS);
}

const NOTE_LABELS = ["what changed", "how it works", "needs you"];

/**
 * Breaks release-note labels at line starts (`What changed:`, `- **Needs you**:` …) with a
 * zero-width space after their first letter. Read step by step, as `labelOf` in
 * packages/domain/src/release-note.ts (no backtracking regex on agent text).
 */
export function defuseNoteLabels(text) {
  return String(text)
    .split("\n")
    .map((line) => {
      let i = 0;
      const skipBlanks = () => {
        // Every whitespace `trimStart` drops (no-break and em spaces too), as the parser does.
        while (i < line.length && /\s/.test(line[i])) i++;
      };
      skipBlanks();
      if ((line[i] === "-" || line[i] === "*") && line[i + 1] === " ") {
        i += 2;
        skipBlanks();
      }
      if (line.startsWith("**", i) || line.startsWith("__", i)) {
        i += 2;
        skipBlanks();
      }
      const lower = line.slice(i, i + 12).toLowerCase();
      if (!NOTE_LABELS.some((label) => lower.startsWith(label))) return line;
      return `${line.slice(0, i + 1)}${ZWSP}${line.slice(i + 1)}`;
    })
    .join("\n");
}

/**
 * The release-note block (ADR-0121, AI-663) a managed repo's required `release-note` check reads:
 * the agent's `releaseNote`, flattened to one line per field, code names split into plain words
 * (AI-1108) and cut to the word caps, so it always passes. Without one (older runs, or no
 * structured result) a note from the ticket title.
 */
export function releaseNoteBlock({ ticketKey, ticketTitle, note }) {
  // The two required lines may not name code (plain-writing rule): rewrite before the word cut.
  let whatChanged = noteField(plainWords(note?.whatChanged), RELEASE_NOTE_CAPS.whatChanged);
  let howItWorks = noteField(plainWords(note?.howItWorks), RELEASE_NOTE_CAPS.howItWorks);
  if (!whatChanged || !howItWorks) {
    whatChanged = noteField(
      plainWords(`${ticketKey}: ${ticketTitle ?? ""}`),
      RELEASE_NOTE_CAPS.whatChanged,
    );
    howItWorks =
      "A build run wrote this change from the ticket; its summary, plan and checks are below.";
  }
  const needsYou = noteField(note?.needsYou, RELEASE_NOTE_CAPS.needsYou);
  return [
    `What changed: ${whatChanged}`,
    `How it works: ${howItWorks}`,
    ...(needsYou ? [`Needs you: ${needsYou}`] : []),
  ];
}

/**
 * The required section headings, in order (AI-666). A copy of `PR_SECTIONS` in
 * packages/domain/src/release-note.ts: the publish job's sparse checkout can't import it, and a
 * test holds the two equal.
 */
export const PR_SECTION_HEADINGS = ["Summary", "Risks", "How verified"];

/** The agent's summary is cut to this many characters, so the sections after it always fit. */
export const MAX_SUMMARY = 8000;

/**
 * AI-1013: headings in the agent's summary become bold lines, so none can end the `## Summary`
 * section (an agent summary opening with `## What changed` left Summary empty and failed the
 * release-note check). Also covers a `## Risks` line that would repeat a required section.
 */
export function demoteHeadings(text) {
  // No fence tracking: `neutralize` runs first and breaks every fence marker, so the pasted
  // text has no real code fences. A `#` line inside a fenced block is demoted too (accepted).
  return text
    .split("\n")
    .map((line) =>
      line.replace(/^[ \t]{0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/, (_m, t) =>
        t ? `**${t.replace(/\*\*/g, "")}**` : "",
      ),
    )
    .join("\n");
}

/** The Risks section: the plan's riskiest step, any failed check, tooling files touched. */
function risks(output, tooling, kept = []) {
  const out = [];
  if (kept.length > 0) out.push("- **Changes kept paths, so only Andy merges it:** see above.");
  if (output) out.push(`- **Riskiest step:** ${neutralize(output.plan.riskiestStep)}`);
  const failed = output ? output.verification.filter((c) => !c.passed).length : 0;
  if (failed > 0) out.push(`- **${failed} of the agent's checks failed:** see How verified.`);
  if (tooling.length > 0)
    out.push("- **Changes tooling or dependency files:** see the warning above.");
  const open = selfReview(output)?.open.length ?? 0;
  if (open > 0) out.push(`- **${open} pre-push review findings left open:** see How verified.`);
  if (!output) out.push("- Unknown: the run returned no structured result; read the diff.");
  return out.length > 0 ? out : ["None reported by the run."];
}

/** A whole count from 0 to 100, else null (the result is agent JSON, read leniently). */
function reviewCount(n) {
  return Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}

/**
 * The build's review of its own diff (AI-724, build.md step 5), or null when the result has none
 * or it is malformed: its counts and at most 10 open findings.
 */
export function selfReview(output) {
  const r = output?.selfReview;
  if (r === null || typeof r !== "object") return null;
  const findings = reviewCount(r.findings);
  const fixed = reviewCount(r.fixed);
  if (findings === null || fixed === null) return null;
  const open = Array.isArray(r.open)
    ? r.open.filter((f) => typeof f === "string" && f.trim() !== "").slice(0, 10)
    : [];
  return { findings, fixed, open };
}

/** The How verified line for the pre-push review, then each finding it left open. */
function selfReviewLines(output) {
  if (!output) return [];
  const r = selfReview(output);
  if (!r) return ["- Pre-push review: not reported by the run.", ""];
  return [
    `- Pre-push review: ${r.findings} findings, ${r.fixed} fixed.`,
    ...r.open.map((f) => `  - Open: ${neutralize(f.slice(0, 500)).replace(/\s+/g, " ")}`),
    "",
  ];
}

/**
 * AI-873 (ADR-0413): the notice that a build's PR changes kept paths and only Andy merges it, each
 * kept file on its own line (path text neutralized, kept on one line), capped; none: no lines.
 */
function keptNotice(kept) {
  if (kept.length === 0) return [];
  const name = (f) =>
    neutralize(f)
      .replace(/`/g, "'")
      .replace(/[\r\n]+/g, " ");
  return [
    "> **Only Andy merges this PR: it changes kept paths (CODEOWNERS, ADR-0124).** The gate never merges it on its own. Kept files:",
    ...kept.slice(0, MAX_KEPT_LISTED).map((f) => `> - \`${name(f)}\``),
    ...(kept.length > MAX_KEPT_LISTED
      ? [`> - and ${kept.length - MAX_KEPT_LISTED} more: see the diff.`]
      : []),
    "",
  ];
}

/**
 * The PR title and description: the ticket link first, any tooling warning, the release-note
 * block, then the structured summary (§4.1).
 */
export function pullRequest({
  controlPlaneUrl,
  projectId,
  ticketKey,
  ticketTitle,
  runId,
  model,
  report,
  tooling = [],
  kept = [],
}) {
  const title = `${ticketKey}: ${ticketTitle}`.replace(/[\r\n]+/g, " ").slice(0, 250);
  const output = hasBuildShape(report?.output) ? report.output : null;
  const head = [
    // First line: the ticket link, which moves the ticket on PR events (ADR-0056).
    `${controlPlaneUrl}/p/${projectId}/t/${ticketKey}`,
    "",
    ...keptNotice(kept),
    ...(tooling.length > 0
      ? [
          `> **Changes tooling or dependency files: review before running this branch locally.** ${tooling
            .slice(0, 10)
            .map((f) => `\`${neutralize(f).replace(/`/g, "'")}\``)
            .join(", ")}${tooling.length > 10 ? ", …" : ""}`,
          "",
        ]
      : []),
    // AI-663: the block the managed repo's required release-note check reads (ADR-0121), after the
    // tooling warning.
    ...releaseNoteBlock({ ticketKey, ticketTitle, note: output?.releaseNote }),
    "",
  ];
  // Agent text below: a label line in it would be read as the note (the check takes each label's
  // first line), so a zero-width space breaks every label there.
  const verification = output?.verification.length
    ? output.verification.flatMap((c) => [
        `- \`${neutralize(c.command).replace(/`/g, "'")}\`: ${c.passed ? "passed" : "**failed**"}`,
        ...(c.output
          ? ["", "  ````text", neutralize(c.output).replace(/^/gm, "  "), "  ````", ""]
          : []),
      ])
    : [
        output
          ? "None reported by the run. This repo's checks run on this PR."
          : "None: the run returned no structured result. This repo's checks run on this PR.",
      ];
  // AI-666: the required sections (PR_SECTIONS in packages/domain/src/release-note.ts, held equal
  // by a test) come first, each never empty, so the release-note check always passes; the
  // summary is cut so the size limit can't drop them.
  const summary = demoteHeadings(neutralize(output?.summary ?? report?.summary ?? ""))
    .trim()
    .slice(0, MAX_SUMMARY);
  const lines = [
    `**Ticket:** ${ticketKey} · **Run:** \`${runId}\` · **Model:** ${model} · **Opened by** the build run (ADR-0063); agent text below is untrusted.`,
    "",
    `## ${PR_SECTION_HEADINGS[0]}`,
    "",
    summary || "The run gave no summary: read the diff.",
    "",
    `## ${PR_SECTION_HEADINGS[1]}`,
    "",
    ...risks(output, tooling, kept),
    "",
    `## ${PR_SECTION_HEADINGS[2]}`,
    "",
    ...selfReviewLines(output),
    ...verification,
  ];
  if (output) {
    const p = output.plan;
    lines.push(
      "",
      "## Plan",
      "",
      "**Files**",
      list(p.files),
      "",
      "**Order of work**",
      p.steps.map((s, i) => `${i + 1}. ${neutralize(s)}`).join("\n"),
      "",
      "**Tests**",
      list(p.tests),
      "",
      "**Rejected alternatives**",
      list(p.rejectedAlternatives),
      "",
      "## Deviations from the plan",
      "",
      list(output.deviations),
    );
    if (output.failingTestFiles.length > 0) {
      lines.push("", "## Failing test first (bug)", "", list(output.failingTestFiles));
    }
  }
  let body = `${head.join("\n")}\n${defuseNoteLabels(lines.join("\n"))}`;
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY - 40)}\n\n…(cut to the size limit)`;
  return { title, body };
}

const BRANCH = /^agent\/[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9-]{1,64}$/;
/**
 * A sync may also push to a session's PR branch (AI-715): `claude/<name>` or `<KEY>/<name>`.
 * The control plane (`SYNC_BRANCH` in packages/domain/src/sync-runs.ts) and the context job check
 * the same list.
 */
const SYNC_BRANCH =
  /^(agent\/[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9-]{1,64}|claude\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}|[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const RUN_ID = /^[A-Za-z0-9-]{1,64}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * Whether the PR may target `base`: only the default branch (AI-769 removed `epic/<KEY>` bases).
 * Anything else is refused, whatever the workflow passed.
 */
export function baseAllowed({ base, defaultBranch }) {
  if (typeof base !== "string" || base === "") return false;
  return typeof defaultBranch === "string" && defaultBranch !== "" && base === defaultBranch;
}

/**
 * A log-safe line: reasons can hold agent-chosen paths, which may contain newlines; a newline
 * followed by `::` would be read as a workflow command.
 */
export function oneLine(text) {
  return String(text)
    .replace(/[\r\n]+/g, " ")
    .replace(/::/g, ": :")
    .slice(0, 500);
}

/** A refusal: the reasons go to the job log as errors; nothing is pushed. */
export class PublishRefused extends Error {
  constructor(reasons) {
    super(reasons.join("; "));
    this.reasons = reasons;
  }
}

/**
 * A failed git call, reported by subcommand, exit code and git's stderr only: the argument list
 * holds the commit message (`KEY: title`) and paths, which are never printed.
 */
export class GitError extends Error {
  constructor(subcommand, status, stderr) {
    super(
      `git ${subcommand} failed (exit ${status ?? "?"}): ${String(stderr ?? "")
        .trim()
        .slice(0, 300)}`,
    );
    this.name = "GitError";
  }
}

/** The git subcommand of an argument list (skipping leading `--global-options`). */
function subcommandOf(args) {
  return args.find((a) => !a.startsWith("-")) ?? "?";
}

/** git, run without a shell; returns stdout. `extraEnv` carries the push credential. */
export function gitRunner(cwd) {
  return (args, extraEnv = {}) => {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      // execFileSync's own message repeats the full command line: never pass it on.
      throw new GitError(subcommandOf(args), err?.status, err?.stderr);
    }
  };
}

async function json(res, what) {
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300).replace(/[\r\n]+/g, " ");
    throw new Error(`${what} returned HTTP ${res.status}: ${text}`);
  }
  return res.json();
}

/** The run's one repo token from the control plane (ADR-0063), masked in the log. */
async function repoToken({ env, fetchImpl, emit }) {
  const audience = encodeURIComponent(env.CONTROL_PLANE_URL);
  const oidc = (
    await json(
      await fetchImpl(`${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${audience}`, {
        headers: { authorization: `bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
      }),
      "the Actions OIDC token request",
    )
  ).value;
  emit(`::add-mask::${oidc}`);
  const { token } = await json(
    await fetchImpl(`${env.CONTROL_PLANE_URL}/github/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${oidc}`, "content-type": "application/json" },
      body: JSON.stringify({ runId: env.RUN_ID }),
    }),
    "POST /github/token",
  );
  if (typeof token !== "string" || token === "")
    throw new Error("POST /github/token gave no token");
  emit(`::add-mask::${token}`);
  return token;
}

/**
 * Pushes `source` to the run's branch. Never forced: GitHub refuses a push that isn't a fast
 * forward, so a branch that moved meanwhile is never overwritten. The credential goes to git
 * through GIT_CONFIG_* env, not argv.
 */
function pushRef({ env, git, emit, token, source }) {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  emit(`::add-mask::${basic}`);
  git(
    ["push", "--quiet", `https://github.com/${env.REPO}.git`, `${source}:refs/heads/${env.BRANCH}`],
    {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    },
  );
}

const SHA = /^[0-9a-f]{40}$/;

/** Lines git writes around a conflict; a resolved file has none left at the start of a line. */
const CONFLICT_MARKER = /^(<{7}|>{7})( |$)/m;

/** Files of `paths` whose staged text still holds a conflict marker. */
export function unresolvedFiles(paths, stagedText) {
  return paths.filter((p) => {
    const text = stagedText(p);
    return text !== null && CONFLICT_MARKER.test(text);
  });
}

/**
 * The files the agent deleted (AI-652): NUL-separated repo paths beside the patch (env DELETED),
 * which the collect step leaves out of the patch, since a binary patch carries a deleted file's
 * whole content (a 29.6 MB binary made MEDI-12's patch 23 MB, over the cap). No file: none.
 * More than MAX_CHANGED_FILES is refused here, before git sees them.
 */
export function deletedPaths(file) {
  if (!file) return [];
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const paths = text.split("\0").filter((p) => p !== "");
  if (paths.length > MAX_CHANGED_FILES) {
    throw new PublishRefused([
      `the change deletes more than ${MAX_CHANGED_FILES} files; split the ticket so each part deletes fewer`,
    ]);
  }
  return paths;
}

/**
 * Applies the agent's change (AI-652): the deleted paths, removed literally (no pathspec magic),
 * then the patch (additions and edits; skipped when empty, as when the change only deletes).
 * `index` true: the index and the checkout; false: the index only (a scratch index for checks).
 * Callers check the staged result (`--raw`), so a deleted protected path is refused there.
 */
export function applyChange({ env, git, index, gitEnv }) {
  // Deletions first: a change that replaces a file with a directory (or the reverse) adds paths
  // the deleted one still blocks.
  const deleted = deletedPaths(env.DELETED);
  if (deleted.length > 0) {
    git(
      ["--literal-pathspecs", "rm", "-q", "-f", ...(index ? [] : ["--cached"]), "--", ...deleted],
      gitEnv,
    );
  }
  const where = index ? "--index" : "--cached";
  if (env.PATCH && !isEmptyFile(env.PATCH)) git(["apply", where, "--binary", env.PATCH], gitEnv);
}

/** True only for a file that exists and is empty; a missing one is left for git to report. */
function isEmptyFile(path) {
  try {
    return statSync(path).size === 0;
  } catch {
    return false;
  }
}

/**
 * A sync run's publish (AI-72, ADR-0083). In the project checkout at the PR head (with history),
 * it repeats the executor's merge of the default branch commit, proves the result is the tree the
 * agent started from (MERGE_TREE), applies the agent's patch (its conflict resolutions and fixes
 * only) with the same path checks as a build, refuses leftover conflict markers, commits the merge
 * with both parents and pushes it as a fast forward of the PR branch. Never rebases or forces.
 */
export async function publishSync({ env, git, fetch: fetchImpl = globalThis.fetch, emit, output }) {
  const reasons = [];
  const branch = env.BRANCH ?? "";
  if (!SYNC_BRANCH.test(branch) || branch.includes("..") || branch.endsWith(".lock")) {
    reasons.push("unexpected branch name");
  }
  if (!RUN_ID.test(env.RUN_ID ?? "")) reasons.push("unexpected run id");
  if (!REPO.test(env.REPO ?? "")) reasons.push("unexpected repository");
  for (const name of ["HEAD_SHA", "MAIN_SHA", "MERGE_TREE"]) {
    if (!SHA.test(env[name] ?? "")) reasons.push(`unexpected ${name}`);
  }
  if (reasons.length > 0) throw new PublishRefused(reasons);
  if (git(["rev-parse", "HEAD"]).trim() !== env.HEAD_SHA) {
    throw new PublishRefused(["the checkout isn't the PR head the run started from"]);
  }

  git(["config", "user.name", "andy-intelligence-control[bot]"]);
  git(["config", "user.email", "andy-intelligence-control[bot]@users.noreply.github.com"]);
  try {
    git(["-c", "core.hooksPath=/dev/null", "merge", "--no-ff", "--no-commit", env.MAIN_SHA]);
  } catch (err) {
    // Exit 1 with conflicts is expected; anything else leaves no merge in progress.
    if (!(err instanceof GitError)) throw err;
  }
  try {
    git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  } catch {
    throw new PublishRefused(["git couldn't start the merge of the default branch"]);
  }
  const conflicted = git(["diff", "--name-only", "--diff-filter=U", "-z"])
    .split("\0")
    .filter((p) => p !== "");
  git(["add", "-A"]);
  const base = git(["write-tree"]).trim();
  if (base !== env.MERGE_TREE) {
    throw new PublishRefused(["the merge didn't reproduce the tree the agent started from"]);
  }

  // Check before anything is applied: the patch goes into a scratch index seeded with the merge
  // tree (never the checkout or the real index), and its paths, modes and the conflicted files'
  // final text are judged there. Only a patch that passes is applied for real.
  const scratch = {
    GIT_INDEX_FILE: join(env.RUNNER_TEMP || tmpdir(), `sync-check-${env.RUN_ID}.index`),
  };
  git(["read-tree", base], scratch);
  applyChange({ env, git, index: false, gitEnv: scratch });
  const entries = parseRaw(
    git(["diff-index", "--cached", "--raw", "-z", "--no-renames", base], scratch),
  );
  const profile = JSON.parse(readFileSync(env.PROFILE, "utf8"));
  let owners;
  try {
    owners = env.CODEOWNERS ? readFileSync(env.CODEOWNERS, "utf8") : "";
  } catch {
    owners = "";
  }
  // The agent's own edits meet the build's path checks; an empty change (a clean merge) is fine.
  const refused = checkChange(entries, protectedGlobs(profile, owners)).filter(
    (r) => r !== "the change is empty",
  );
  const stagedText = (path) => {
    try {
      return git(["show", `:${path}`], scratch);
    } catch {
      return null; // deleted in the resolution
    }
  };
  for (const path of unresolvedFiles(conflicted, stagedText)) {
    refused.push(`${path}: conflict markers left`);
  }
  if (refused.length > 0) throw new PublishRefused(refused);
  // Allowed but flagged, as for a build (ADR-0063): the run records them and the gate vetoes them.
  const tooling = toolingFiles(entries);
  applyChange({ env, git, index: true });

  const tree = git(["write-tree"]).trim();
  const commit = git([
    "commit-tree",
    tree,
    "-p",
    env.HEAD_SHA,
    "-p",
    env.MAIN_SHA,
    "-m",
    `Merge the default branch into ${env.BRANCH}`,
    "-m",
    `Agent-Run: ${env.RUN_ID}`,
  ]).trim();
  const token = await repoToken({ env, fetchImpl, emit });
  pushRef({ env, git, emit, token, source: commit });
  output("branch", env.BRANCH);
  output("head_sha", commit);
  output("tooling_files", JSON.stringify(tooling));
  emit(
    `Pushed the merge to ${env.BRANCH}${conflicted.length ? ` (${conflicted.length} conflicted file(s) resolved)` : ""}.`,
  );
  return { branch: env.BRANCH, headSha: commit, conflicted, tooling };
}

/**
 * A fix run's publish (AI-443, ADR-0178). In the project checkout at the PR head the agent
 * started from, it checks the agent's patch with the same path checks as a build (in a scratch
 * index first; an empty change is refused), applies it, commits it on top of that head and pushes
 * it as a fast forward of the PR branch. Never rebases or forces; runs none of the change.
 */
/** AI-831 (ADR-0293): caps on a fix run's replies to review findings (`FIX_LIMITS`). */
export const REPLY_LIMITS = { replies: 10, finding: 300, evidence: 1500 };
/** First line of the comment that carries a fix run's answers. */
export const ANSWERS_MARKER = "<!-- andy-intelligence:review-answers -->";

/**
 * One plain line: no newlines (a line starting `##` would pass for a comment heading) and no raw
 * HTML (a hidden `<!-- -->` would reach the reviewer but not Andy's eyes).
 */
const flat = (text, max) =>
  neutralize(
    String(text)
      .replace(/[\r\n\t]+/g, " ")
      .replace(/</g, "&lt;")
      .trim(),
  ).slice(0, max);

/** The fix agent's replies from its report, checked and capped; [] when there are none. */
export function fixReplies(reportText) {
  let replies;
  try {
    replies = JSON.parse(reportText ?? "")?.output?.replies;
  } catch {
    return [];
  }
  if (!Array.isArray(replies)) return [];
  return replies
    .filter(
      (r) =>
        r &&
        typeof r.finding === "string" &&
        r.finding.trim() !== "" &&
        typeof r.evidence === "string" &&
        r.evidence.trim() !== "" &&
        (r.answer === "fixed" || r.answer === "not_a_problem"),
    )
    .slice(0, REPLY_LIMITS.replies)
    .map((r) => ({
      finding: flat(r.finding, REPLY_LIMITS.finding),
      answer: r.answer,
      evidence: flat(r.evidence, REPLY_LIMITS.evidence),
    }));
}

/** The PR comment with the answers; `commit` is the fix commit (null: nothing pushed). */
export function answersComment({ replies, runId, commit }) {
  const lines = replies.map((r) =>
    r.answer === "fixed"
      ? `- **${r.finding}**: fixed${commit ? ` in ${commit.slice(0, 7)}` : ""}. ${r.evidence}`
      : `- **${r.finding}**: not a problem. ${r.evidence}`,
  );
  return [
    ANSWERS_MARKER,
    `**Answers to the review findings** from fix task \`${runId}\` (agent text, ADR-0293). A reply never clears a blocker.`,
    "",
    ...lines,
  ].join("\n");
}

/**
 * Posts the answers on the run's open PR, before any push so the review on the new head reads
 * them. Refused unless exactly one open PR has the run's branch as its head, still at `headSha`.
 */
async function postAnswers({ env, fetchImpl, token, headSha, body }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
  };
  const owner = env.REPO.split("/")[0];
  const prs = await json(
    await fetchImpl(
      `https://api.github.com/repos/${env.REPO}/pulls?state=open&head=${encodeURIComponent(`${owner}:${env.BRANCH}`)}`,
      { headers },
    ),
    "finding the pull request",
  );
  const open = Array.isArray(prs) ? prs : [];
  if (open.length === 0) {
    throw new PublishRefused(["the PR was closed or merged while the fix ran"]);
  }
  if (open.length > 1) {
    throw new PublishRefused([
      "more than one open PR has this branch as its head; close the extra PRs",
    ]);
  }
  if (!Number.isInteger(open[0]?.number)) {
    throw new PublishRefused(["the pull request lookup returned no usable PR number"]);
  }
  if (open[0]?.head?.sha !== headSha) {
    throw new PublishRefused(["the PR was pushed to while the fix ran"]);
  }
  await json(
    await fetchImpl(`https://api.github.com/repos/${env.REPO}/issues/${open[0].number}/comments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ body }),
    }),
    "posting the answers",
  );
}

export async function publishFix({ env, git, fetch: fetchImpl = globalThis.fetch, emit, output }) {
  const reasons = [];
  if (!BRANCH.test(env.BRANCH ?? "")) reasons.push("unexpected branch name");
  if (!RUN_ID.test(env.RUN_ID ?? "")) reasons.push("unexpected run id");
  if (!REPO.test(env.REPO ?? "")) reasons.push("unexpected repository");
  if (!SHA.test(env.HEAD_SHA ?? "")) reasons.push("unexpected HEAD_SHA");
  // AI-831: answers alone (no patch) are posted and nothing is pushed.
  const replies = fixReplies(env.REPORT);
  if (!env.PATCH && replies.length === 0) reasons.push("no change to publish");
  if (reasons.length > 0) throw new PublishRefused(reasons);
  if (git(["rev-parse", "HEAD"]).trim() !== env.HEAD_SHA) {
    throw new PublishRefused(["the checkout isn't the PR head the run started from"]);
  }
  if (!env.PATCH) {
    const token = await repoToken({ env, fetchImpl, emit });
    const body = answersComment({ replies, runId: env.RUN_ID, commit: null });
    await postAnswers({ env, fetchImpl, token, headSha: env.HEAD_SHA, body });
    output("branch", env.BRANCH);
    emit(`Posted ${replies.length} answer(s) on the PR; nothing pushed.`);
    return { branch: env.BRANCH, headSha: null, tooling: [], answered: replies.length };
  }

  // Check before anything is applied: the patch goes into a scratch index seeded with the PR
  // head's tree (never the checkout or the real index). Only a patch that passes is applied.
  const scratch = {
    GIT_INDEX_FILE: join(env.RUNNER_TEMP || tmpdir(), `fix-check-${env.RUN_ID}.index`),
  };
  git(["read-tree", env.HEAD_SHA], scratch);
  applyChange({ env, git, index: false, gitEnv: scratch });
  const entries = parseRaw(
    git(["diff-index", "--cached", "--raw", "-z", "--no-renames", env.HEAD_SHA], scratch),
  );
  const profile = JSON.parse(readFileSync(env.PROFILE, "utf8"));
  let owners;
  try {
    owners = env.CODEOWNERS ? readFileSync(env.CODEOWNERS, "utf8") : "";
  } catch {
    owners = "";
  }
  const refused = checkChange(entries, protectedGlobs(profile, owners));
  if (refused.length > 0) throw new PublishRefused(refused);
  // Allowed but flagged, as for a build (ADR-0063): the run records them and the gate vetoes them.
  const tooling = toolingFiles(entries);
  applyChange({ env, git, index: true });

  git(["config", "user.name", "andy-intelligence-control[bot]"]);
  git(["config", "user.email", "andy-intelligence-control[bot]@users.noreply.github.com"]);
  const tree = git(["write-tree"]).trim();
  const commit = git([
    "commit-tree",
    tree,
    "-p",
    env.HEAD_SHA,
    "-m",
    replies.length > 0
      ? `Fix review findings on ${env.BRANCH}`
      : `Fix failed checks on ${env.BRANCH}`,
    "-m",
    `Agent-Run: ${env.RUN_ID}`,
  ]).trim();
  const token = await repoToken({ env, fetchImpl, emit });
  if (replies.length > 0) {
    const body = answersComment({ replies, runId: env.RUN_ID, commit });
    await postAnswers({ env, fetchImpl, token, headSha: env.HEAD_SHA, body });
  }
  pushRef({ env, git, emit, token, source: commit });
  output("branch", env.BRANCH);
  output("head_sha", commit);
  output("tooling_files", JSON.stringify(tooling));
  emit(`Pushed the fix to ${env.BRANCH}.`);
  return { branch: env.BRANCH, headSha: commit, tooling };
}

/**
 * The whole publish job. `git` and `fetch` are injectable for tests; `emit` writes a workflow
 * command or log line; `output` a step output.
 */
export async function publish({ env, git, fetch: fetchImpl = globalThis.fetch, emit, output }) {
  const reasons = [];
  if (!BRANCH.test(env.BRANCH ?? "")) reasons.push("unexpected branch name");
  if (!RUN_ID.test(env.RUN_ID ?? "")) reasons.push("unexpected run id");
  if (!REPO.test(env.REPO ?? "")) reasons.push("unexpected repository");
  if (!baseAllowed({ base: env.BASE, defaultBranch: env.DEFAULT_BRANCH })) {
    reasons.push("unexpected base branch");
  }
  if (reasons.length > 0) throw new PublishRefused(reasons);
  let report;
  try {
    report = JSON.parse(env.REPORT ?? "null");
  } catch {
    report = null;
  }

  git(["config", "user.name", "andy-intelligence-control[bot]"]);
  git(["config", "user.email", "andy-intelligence-control[bot]@users.noreply.github.com"]);
  applyChange({ env, git, index: true });
  const entries = parseRaw(git(["diff", "--cached", "--raw", "-z", "--no-renames"]));
  const profile = JSON.parse(readFileSync(env.PROFILE, "utf8"));
  let owners;
  try {
    owners = env.CODEOWNERS ? readFileSync(env.CODEOWNERS, "utf8") : "";
  } catch {
    owners = "";
  }
  // AI-873 (ADR-0413): a build may change kept paths the profile doesn't deny; they are listed on
  // the PR and the gate holds it for Andy. Sync and fix runs still refuse every kept path.
  const refused = checkChange(entries, deniedGlobs(profile));
  if (refused.length > 0) throw new PublishRefused(refused);
  const tooling = toolingFiles(entries);
  const kept = keptChanges(entries, owners);
  if (kept.length > 0) emit(`Changes ${kept.length} kept path(s): only Andy merges the PR.`);

  const message = `${env.TICKET_KEY}: ${env.TICKET_TITLE}`.replace(/[\r\n]+/g, " ").slice(0, 250);
  const trailer = `Agent-Run: ${env.RUN_ID}`;
  const tests = Array.isArray(report?.output?.failingTestFiles)
    ? report.output.failingTestFiles.filter((f) => typeof f === "string" && f !== "")
    : [];
  const staged = () => git(["diff", "--cached", "--name-only"]).trim() !== "";
  if (tests.length > 0) {
    // Bug tickets: the failing test in its own commit first. Literal: no pathspec magic.
    git(["reset", "-q"]);
    try {
      git(["--literal-pathspecs", "add", "--", ...tests]);
    } catch {
      emit("Some failingTestFiles aren't in the change; committing what is.");
    }
    if (staged()) git(["commit", "-q", "-m", `${message}: failing test`, "-m", trailer]);
    git(["add", "-A"]);
  }
  if (staged()) git(["commit", "-q", "-m", message, "-m", trailer]);

  const token = await repoToken({ env, fetchImpl, emit });
  pushRef({ env, git, emit, token, source: "HEAD" });
  output("branch", env.BRANCH);
  output("tooling_files", JSON.stringify(tooling));
  emit(`Pushed ${env.BRANCH}.`);

  if (report?.status !== "succeeded") {
    emit("The agent failed: branch kept for Andy, no pull request.");
    return { branch: env.BRANCH, pullRequest: null, tooling };
  }
  const pr = pullRequest({
    controlPlaneUrl: env.CONTROL_PLANE_URL,
    projectId: env.PROJECT_ID,
    ticketKey: env.TICKET_KEY,
    ticketTitle: env.TICKET_TITLE,
    runId: env.RUN_ID,
    model: env.MODEL,
    report,
    tooling,
    kept,
  });
  const opened = await json(
    await fetchImpl(`https://api.github.com/repos/${env.REPO}/pulls`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ...pr, head: env.BRANCH, base: env.BASE }),
    }),
    "opening the pull request",
  );
  const url = typeof opened?.html_url === "string" ? opened.html_url : null;
  if (url) output("pull_request", url);
  emit(`Opened ${url ?? "a pull request"}.`);
  return { branch: env.BRANCH, pullRequest: url, tooling };
}

async function main() {
  const [command] = process.argv.slice(2);
  const env = process.env;
  if (command === "install-drift") {
    // The sync merge step (AI-72) and the fix guard (AI-443): NUL-separated paths on stdin (git
    // diff -z against the default branch); prints the install inputs among them as a JSON array.
    const paths = readFileSync(0, "utf8")
      .split("\0")
      .filter((p) => p !== "");
    process.stdout.write(`${JSON.stringify(installDrift(paths))}\n`);
    return;
  }
  if (command === "drop-placeholders") {
    // The agent job's collect step, before `git add -A` (env WORKSPACE, MANIFEST).
    try {
      dropSandboxPlaceholders({
        root: env.WORKSPACE,
        manifest: env.MANIFEST,
        emit: (line) => process.stdout.write(`${line}\n`),
      });
    } catch (err) {
      process.stdout.write(`::error title=claude-executor::${oneLine(err.message)}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (command !== "publish" && command !== "sync" && command !== "fix") {
    throw new Error(
      "usage: executor-publish.mjs publish | sync | fix | install-drift | drop-placeholders",
    );
  }
  try {
    await (command === "sync" ? publishSync : command === "fix" ? publishFix : publish)({
      env,
      git: gitRunner(process.cwd()),
      emit: (line) => process.stdout.write(`${line}\n`),
      output: (name, value) => appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`),
    });
  } catch (err) {
    const reasons = err instanceof PublishRefused ? err.reasons : [err.message];
    for (const r of reasons) process.stdout.write(`::error title=claude-executor::${oneLine(r)}\n`);
    // AI-652: the report job sends this as the run's executorError, so the ticket says why.
    if (env.GITHUB_OUTPUT)
      appendFileSync(env.GITHUB_OUTPUT, `error=${oneLine(reasons.join("; "))}\n`);
    process.exitCode = 1;
  }
}

// Real paths on both sides: a checkout under a symlinked temp directory still runs main().
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
