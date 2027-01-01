// Executor publish (ADR-0063), the PR description: the title and body a build run's PR opens with
// (ticket link, kept-path and tooling notices, release-note block, required sections, plan).
// Agent text is untrusted: it is neutralized before it reaches markdown. Split out of
// executor-publish.mjs (AI-1101), which re-exports every exported name here.

/** GitHub rejects descriptions over 65,536 characters. */
export const MAX_BODY = 60000;
/** Kept files named in the PR body (AI-873); the rest are counted. */
export const MAX_KEPT_LISTED = 50;

/** Zero-width space: breaks @-mentions and code fences without changing how text reads. */
const ZWSP = String.fromCodePoint(0x200b);

/** Untrusted text made safe to paste into markdown: no @-mentions, no fence breaks. */
export function neutralize(text) {
  return String(text)
    .replace(/@(?=[A-Za-z0-9])/g, `@${ZWSP}`)
    .replace(/`{3,}|~{3,}/g, (m) => m.split("").join(ZWSP));
}

const list = (items) =>
  items.length === 0 ? "None." : items.map((i) => `- ${neutralize(i)}`).join("\n");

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
 * structured result) a note from the ticket title. `Needs you` comes from the build's Andy-only
 * hand-off steps (AI-1129, ADR-0452); a result written before them falls back to `note.needsYou`.
 */
export function releaseNoteBlock({ ticketKey, ticketTitle, note, handOffs, held }) {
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
  const andySteps = Array.isArray(handOffs)
    ? handOffs
        .filter((h) => h?.onlyAndy === true && typeof h.step === "string" && h.step.trim())
        .map((h) => h.step.trim().replace(/[.;\s]+$/, ""))
    : [];
  // AI-1281: held workflow files come first, so the word cut never drops the installation link.
  const heldStep = held?.files?.length
    ? `Accept workflows write on ${held.acceptUrl ? `[the App installation](${held.acceptUrl})` : "the App installation"}, then rerun the build: its workflow files were held`
    : null;
  const steps = [...(heldStep ? [heldStep] : []), ...andySteps];
  const needsYou = noteField(
    steps.length > 0 ? `${steps.join("; ")}.` : note?.needsYou,
    RELEASE_NOTE_CAPS.needsYou,
  );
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

/** Checks named as not run, at most (`UNRUN_CHECK_LIMITS.max` in packages/contracts). */
const MAX_UNRUN = 10;

/**
 * AI-1557 (ADR-0785): the checks the build's sandbox couldn't run, each on one line, under How
 * verified; none: no lines. Read leniently: an entry without a command is left out.
 */
function unrunLines(output) {
  const checks = (Array.isArray(output?.unrunChecks) ? output.unrunChecks : [])
    .filter((c) => typeof c?.command === "string" && c.command.trim() !== "")
    .slice(0, MAX_UNRUN);
  if (checks.length === 0) return [];
  const line = (text, max) => neutralize(text).replace(/\s+/g, " ").trim().slice(0, max);
  return [
    "",
    "### Not run in the build",
    "",
    ...checks.map((c) => {
      const why = typeof c.reason === "string" ? line(c.reason, 300) : "";
      return `- \`${line(c.command, 200).replace(/`/g, "'")}\`${why ? `: ${why}` : ""}`;
    }),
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
 * AI-1281 (ADR-0643): the notice that publish held a build's workflow files because the GitHub App
 * lacks workflows write: the PR is incomplete until Andy accepts it and the build runs again.
 */
function heldNotice(held) {
  const files = held?.files ?? [];
  if (files.length === 0) return [];
  const name = (f) =>
    neutralize(f)
      .replace(/`/g, "'")
      .replace(/[\r\n]+/g, " ");
  const page = held.acceptUrl
    ? `[the App's installation page](${held.acceptUrl})`
    : "the App's installation page";
  return [
    `> **Incomplete: don't merge yet.** GitHub takes workflow files only from a token with workflows write, which the GitHub App hasn't accepted on this repo, so these files were held. Accept it on ${page}, then run the build again. Held files:`,
    ...files.slice(0, MAX_KEPT_LISTED).map((f) => `> - \`${name(f)}\``),
    ...(files.length > MAX_KEPT_LISTED ? [`> - and ${files.length - MAX_KEPT_LISTED} more.`] : []),
    "",
  ];
}

/** The warning that a build changes tooling or dependency files; none: no lines. */
function toolingNotice(tooling) {
  if (tooling.length === 0) return [];
  const names = tooling.slice(0, 10).map((f) => `\`${neutralize(f).replace(/`/g, "'")}\``);
  return [
    `> **Changes tooling or dependency files: review before running this branch locally.** ${names.join(", ")}${tooling.length > 10 ? ", …" : ""}`,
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
  held = { files: [], acceptUrl: null },
  agentFiles = [],
}) {
  const title = `${ticketKey}: ${ticketTitle}`.replace(/[\r\n]+/g, " ").slice(0, 250);
  const output = hasBuildShape(report?.output) ? report.output : null;
  const head = [
    // First line: the ticket link, which moves the ticket on PR events (ADR-0056).
    `${controlPlaneUrl}/p/${projectId}/t/${ticketKey}`,
    "",
    ...heldNotice(held),
    ...keptNotice(kept),
    // AI-1575: why agent rules files change, and the edits left out (`agentFilesNotice`).
    ...agentFiles,
    ...toolingNotice(tooling),
    // AI-663: the block the managed repo's required release-note check reads (ADR-0121), after the
    // tooling warning.
    ...releaseNoteBlock({
      ticketKey,
      ticketTitle,
      note: output?.releaseNote,
      handOffs: output?.handOffs,
      held,
    }),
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
    ...unrunLines(output),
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
