// Project baseline as one pull request from the App (AI-113, ADR-0031, ADR-0038). Pure: what to
// write into a registered repo and the report of what was applied, what differs and what was
// skipped. The registration PR never overwrites a file, never writes workflows or agent settings,
// and never changes GitHub settings; the report says what Andy runs for those. An update PR
// (ADR-0202) passes `holdWorkflows: false` and writes managed workflows and agent settings too.
import {
  BASELINE_CLI,
  baselineRecord,
  deployFlags,
  mergeLines,
  normalizePins,
  presentGroups,
} from "./files.mjs";

/**
 * Paths the registration PR leaves out: workflows and agent settings (ADR-0142); `finish` adds
 * them. The update PR writes them (ADR-0202: the App holds `workflows`, ADR-0116).
 */
export const HELD_BY_APP = /^\.(github\/workflows|claude)(\/|$)/i;

export const RECORD_PATH = ".andy/baseline.json";

/** At most this many settings differences in the report; the rest are counted (ADR-0028). */
export const MAX_SETTING_LINES = 30;

const sameManaged = (want, have, source) =>
  normalizePins(want, source).text === normalizePins(have, source).text;

/**
 * Plans the baseline PR. `rendered` is `renderFiles(...)`; `target` maps each path the plan
 * asks about to the repo's text or null (missing). Returns { files, applied, differs, skipped,
 * held }: files to commit ({ path, content }), and report entries ({ path, note }).
 */
export function planBaselinePr(
  rendered,
  target,
  { source, sha, ref, date, deployKind = "none", environments = "prod-only", holdWorkflows = true },
) {
  const read = (p) => target.get(p) ?? null;
  const files = [];
  const applied = [];
  const differs = [];
  const skipped = [];
  const held = [];

  for (const f of rendered.managed) {
    const have = read(f.path);
    if (holdWorkflows && HELD_BY_APP.test(f.path)) {
      if (have === null) held.push({ path: f.path, note: "missing" });
      else if (!sameManaged(f.content, have, source))
        held.push({ path: f.path, note: "differs from the baseline; left unchanged" });
      continue;
    }
    if (have === null) {
      files.push({ path: f.path, content: f.content });
      applied.push({ path: f.path, note: "added" });
    } else if (!sameManaged(f.content, have, source)) {
      differs.push({ path: f.path, note: "differs from the baseline; left unchanged" });
    }
  }

  for (const f of rendered.lines) {
    const have = read(f.path);
    const merged = mergeLines(have, f.lines);
    if (merged !== (have ?? "")) {
      files.push({ path: f.path, content: merged });
      applied.push({
        path: f.path,
        note: have === null ? "added" : "missing baseline lines appended",
      });
    }
  }

  const present = presentGroups(rendered.seed, (p) => read(p) !== null);
  for (const f of rendered.seed) {
    if (f.group && present.has(f.group) && read(f.path) === null) {
      skipped.push({
        path: f.path,
        note: `not added: other \`${f.group}/\` files are already there, and the group is added only whole`,
      });
    } else if (read(f.path) === null) {
      files.push({ path: f.path, content: f.content });
      const own = f.ownAppNote && read("package.json") !== null ? `; ${f.ownAppNote}` : "";
      applied.push({ path: f.path, note: `added (seed: the project's own from now on)${own}` });
    } else {
      skipped.push({ path: f.path, note: "already there (seed: the project's own)" });
    }
  }

  // The starter needs `pnpm install` for its lockfile, which the App can't run.
  if (read("package.json") === null) {
    for (const f of rendered.starter) {
      skipped.push({ path: f.path, note: "starter file: needs `pnpm install`; run `files`" });
    }
  }

  const record = read(RECORD_PATH);
  if (record === null) {
    files.push({
      path: RECORD_PATH,
      content: baselineRecord({ source, sha, ref, date, deployKind }),
    });
    applied.push({ path: RECORD_PATH, note: `added (baseline ${sha.slice(0, 7)})` });
  } else {
    let parsed = null;
    try {
      parsed = JSON.parse(record);
    } catch {
      // A record that isn't JSON is reported as differing, like any other.
    }
    if ((parsed?.version ?? null) !== sha) {
      differs.push({ path: RECORD_PATH, note: "records another baseline; left unchanged" });
    }
    // `check` and a later `files` render from the recorded kind, so a project whose setting
    // changed since must be re-rendered with the new one (AI-206: M6.17).
    const recordedKind = parsed?.deployKind ?? "none";
    if (parsed && recordedKind !== deployKind) {
      differs.push({
        path: RECORD_PATH,
        note: `records deploy kind \`${String(recordedKind)}\`, but the project's is \`${deployKind}\`: run \`files <repo> --ref <ref>${deployFlags({ deployKind, environments }) || " --deploy-kind none"}\``,
      });
    }
  }

  return { files, applied, differs, skipped, held };
}

/**
 * The files `finish` adds to the App's PR branch: held ones (`HELD_BY_APP`) the branch doesn't
 * have. `exists(path)` says whether the branch has it; an existing one, even if it differs, is
 * never overwritten.
 */
export function heldToAdd(rendered, exists) {
  return rendered.managed.filter((f) => HELD_BY_APP.test(f.path) && !exists(f.path));
}

/** Every path `planBaselinePr` reads from the target repo. */
export function pathsToRead(rendered) {
  return [
    ...rendered.managed.map((f) => f.path),
    ...rendered.lines.map((f) => f.path),
    ...rendered.seed.map((f) => f.path),
    "package.json",
    RECORD_PATH,
  ];
}

/**
 * A value for one report line, as an inline code span: JSON, backticks and newlines removed, at
 * most 120 characters. Values come from the target repo, so markdown, links and @mentions in
 * them must not render (they are data, never instructions).
 */
function show(value) {
  const raw = (JSON.stringify(value) ?? String(value)).replace(/[`\r\n]/g, "'");
  const text = raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  return `\`${text}\``;
}

const list = (entries) => entries.map((e) => `- \`${e.path}\`: ${e.note}`).join("\n");

/** The settings part of the report: each section's status and its differences, capped. */
function settingsReport(settings, repo) {
  const apply = [
    "",
    "The App doesn't change GitHub settings. To see and apply them, with your `gh` login:",
    "",
    "```bash",
    `${BASELINE_CLI} apply ${repo} --dry-run`,
    `${BASELINE_CLI} apply ${repo}`,
    "```",
  ];
  if (settings.error) {
    return [`Couldn't read them: ${show(settings.error)}.`, ...apply].join("\n");
  }
  const lines = [];
  let shown = 0;
  let hidden = 0;
  for (const r of settings.results) {
    const what =
      r.status === "ok"
        ? "matches"
        : r.status === "drift"
          ? "differs; left unchanged"
          : r.error && !/HTTP 40[13]/.test(r.error)
            ? `couldn't read: ${show(r.error)}`
            : "couldn't read (the App has no administration permission)";
    lines.push(`- ${r.section}: ${what}`);
    for (const d of r.status === "drift" ? r.diffs : []) {
      if (shown >= MAX_SETTING_LINES) {
        hidden++;
        continue;
      }
      shown++;
      lines.push(`  - \`${d.setting || "(whole)"}\`: want ${show(d.want)}, have ${show(d.have)}`);
    }
  }
  if (hidden > 0) lines.push(`- and ${hidden} more differences: run \`apply --dry-run\``);
  return [...lines, ...apply].join("\n");
}

/**
 * The release-note block a baseline PR carries, so it passes the `release-note` check it brings
 * (AI-490, ADR-0121): within the word caps whatever the ref.
 */
export function baselineReleaseNote(ref) {
  return [
    `What changed: This repo moves to the andy-intelligence project baseline \`${ref}\`: shared checks, workflows, agent settings and GitHub settings.`,
    "How it works: Managed files are rewritten to match the baseline at that commit; seed files are only added when missing. Settings are applied separately.",
  ].join("\n");
}

/** Markdown for the PR description: what was applied, differs, was skipped or left out. */
export function renderReport({
  repo,
  source,
  sha,
  ref,
  branch,
  plan,
  settings,
  deployKind = "none",
}) {
  const kind = deployKind === "none" ? "" : ` --deploy-kind ${deployKind}`;
  const section = (title, entries, empty) =>
    `### ${title} (${entries.length})\n\n${entries.length ? list(entries) : empty}`;
  const parts = [
    baselineReleaseNote(ref),
    "## Project baseline",
    `From \`${source}\` at \`${sha.slice(0, 7)}\` (\`${ref}\`), opened by the andy-intelligence App when this repo was registered (AI-113). Nothing that was already here is overwritten.`,
    section("Applied", plan.applied, "Nothing: every file the App may write is already here."),
    section("Differs: left unchanged", plan.differs, "Nothing."),
    section("Skipped", plan.skipped, "Nothing."),
    `### Left out for you to add (${plan.held.length})\n\n${
      plan.held.length === 0
        ? "Nothing."
        : [
            "The App can't write workflows or agent settings. With your `gh` login, this commits the missing ones to this PR's branch:",
            "",
            "```bash",
            `${BASELINE_CLI} finish ${repo} --ref ${sha} --branch ${branch}${kind}`,
            "```",
            "",
            list(plan.held),
          ].join("\n")
    }`,
    `### GitHub settings: report only\n\n${settingsReport(settings, repo)}`,
  ];
  return `${parts.join("\n\n")}\n`;
}
