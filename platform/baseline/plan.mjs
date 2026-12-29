// Platform files as one pull request from the App (AI-113, ADR-0031, ADR-0038). Pure: what to
// write into a registered repo and the report of what was applied, what differs and what was
// skipped. The registration PR never overwrites a file and never changes GitHub settings; it
// writes missing workflows and agent settings when the App's installation accepted `workflows`
// (AI-563, `holdWorkflows: false`), and holds them otherwise. An update PR (ADR-0202) also passes
// `holdWorkflows: false` and overwrites differing platform-owned files. Project extension files
// (AI-772: `EXTENSIONS`) are never written; a project step that reuses a platform name stops it.
import { checkExtensions, EXTENSIONS } from "./extensions.mjs";
import {
  BASELINE_CLI,
  baselineRecord,
  deployFlags,
  forRepo,
  mergeLines,
  normalizePins,
  presentGroups,
} from "./files.mjs";

/**
 * Workflows and agent settings: planned like any managed file with `holdWorkflows: false` (every
 * App PR whose installation accepted `workflows`: AI-563, ADR-0202), held otherwise (ADR-0142).
 * The CLI's `finish` still adds held ones to an older registration PR's branch.
 */
export const HELD_BY_APP = /^\.(github\/workflows|claude)(\/|$)/i;

export const RECORD_PATH = ".andy/baseline.json";

/** At most this many settings differences in the report; the rest are counted (ADR-0028). */
export const MAX_SETTING_LINES = 30;

const sameManaged = (want, have, source) =>
  normalizePins(want, source).text === normalizePins(have, source).text;

/** Whether `have` pins a platform action at a commit other than `sha` (AI-1345). */
const stalePins = (have, source, sha) =>
  [...normalizePins(have, source).shas].some((s) => s !== sha);

/**
 * Plans the platform files PR. `rendered` is `renderFiles(...)`; `target` maps each path the plan
 * asks about to the repo's text or null (missing). Returns { files, applied, differs, skipped,
 * held, repin }: files to commit ({ path, content }), and report entries ({ path, note }).
 * `repin` lists managed files that match but pin platform actions at an older commit (AI-1345):
 * not drift, but an update PR rewrites them so their checks run the new action code. Throws when
 * a project extension file reuses a platform job or hook name (AI-772).
 */
export function planBaselinePr(
  rendered,
  target,
  {
    source,
    sha,
    ref,
    date,
    deployKind = "none",
    environments = "prod-only",
    holdWorkflows = true,
    skip = [],
    overrides = null,
  },
) {
  const read = (p) => target.get(p) ?? null;
  // AI-585: paths the project turned off or keeps its own version of: never written, never
  // reported. `overrides` is what the record should mirror (null: nothing deviates).
  const left = new Set(skip);
  // AI-772: a project job or hook with a platform name would replace one of the two: stop.
  checkExtensions(
    forRepo(rendered.managed, (p) => read(p) !== null).filter((f) => !left.has(f.path)),
    read,
  );
  const files = [];
  const applied = [];
  const differs = [];
  const skipped = [];
  const held = [];
  const repin = [];

  for (const f of forRepo(rendered.managed, (p) => read(p) !== null)) {
    if (left.has(f.path)) continue;
    const have = read(f.path);
    if (holdWorkflows && HELD_BY_APP.test(f.path)) {
      if (have === null) held.push({ path: f.path, note: "missing" });
      else if (!sameManaged(f.content, have, source))
        held.push({ path: f.path, note: "differs from the platform files; left unchanged" });
      continue;
    }
    if (have === null) {
      files.push({ path: f.path, content: f.content });
      applied.push({ path: f.path, note: "added" });
    } else if (!sameManaged(f.content, have, source)) {
      differs.push({ path: f.path, note: "differs from the platform files; left unchanged" });
    } else if (stalePins(have, source, sha)) {
      repin.push({
        path: f.path,
        note: `pins an older platform commit; moves to ${sha.slice(0, 7)}`,
      });
    }
  }

  for (const f of rendered.lines) {
    if (left.has(f.path)) continue;
    const have = read(f.path);
    const merged = mergeLines(have, f.lines);
    if (merged !== (have ?? "")) {
      files.push({ path: f.path, content: merged });
      applied.push({
        path: f.path,
        note: have === null ? "added" : "missing platform lines appended",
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
      applied.push({
        path: f.path,
        note: `added (starter file: the project's own from now on)${own}`,
      });
    } else {
      skipped.push({ path: f.path, note: "already there (starter file: the project's own)" });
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
      content: baselineRecord({ source, sha, ref, date, deployKind, overrides }),
    });
    applied.push({ path: RECORD_PATH, note: `added (platform files ${sha.slice(0, 7)})` });
  } else {
    let parsed = null;
    try {
      parsed = JSON.parse(record);
    } catch {
      // A record that isn't JSON is reported as differing, like any other.
    }
    if ((parsed?.version ?? null) !== sha) {
      differs.push({
        path: RECORD_PATH,
        note: "records another platform files version; left unchanged",
      });
    }
    if (parsed && JSON.stringify(parsed.overrides ?? null) !== JSON.stringify(overrides)) {
      differs.push({ path: RECORD_PATH, note: "records other platform files overrides" });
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

  return { files, applied, differs, skipped, held, repin };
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
    ...rendered.managed.flatMap((f) => (f.ifRepoHas ? [f.path, f.ifRepoHas] : [f.path])),
    ...rendered.lines.map((f) => f.path),
    ...rendered.seed.map((f) => f.path),
    ...EXTENSIONS.map((f) => f.path),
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
 * The release-note block a platform files PR carries, so it passes the `release-note` check it brings
 * (AI-490, ADR-0121): within the word caps whatever the ref.
 */
export function baselineReleaseNote(ref) {
  return [
    `What changed: This repo moves to the andy-intelligence platform files \`${ref}\`: shared checks, workflows, agent settings and GitHub settings.`,
    "How it works: Platform-owned files are rewritten to match the platform files at that commit; starter files are only added when missing. Settings are applied separately.",
  ].join("\n");
}

/**
 * The Risks and How verified sections every platform files PR ends with (AI-666: the `release-note`
 * check fails a PR without them; names from `PR_SECTIONS` in packages/domain/src/release-note.ts,
 * held equal by plan.test.mjs's sibling in the domain tests).
 */
export function baselinePrSections(ref) {
  return [
    "## Risks",
    "",
    "Changed workflows and required checks can block this repo's merges until they pass; a new check may fail on code that passed before.",
    "",
    "## How verified",
    "",
    `Every file is copied unchanged from the platform files \`${ref}\`, where its own checks passed. This repo's checks run on this PR with the new workflows.`,
  ].join("\n");
}

/** Markdown for the PR description: what was applied, differs, was skipped or left out. */
export function renderReport({ repo, source, sha, ref, plan, settings, appAccess = null }) {
  const section = (title, entries, empty) =>
    `### ${title} (${entries.length})\n\n${entries.length ? list(entries) : empty}`;
  const page = appAccess
    ? `[the App's installation page](${appAccess.acceptUrl})`
    : "the App's installation page";
  const parts = [
    baselineReleaseNote(ref),
    "## Summary",
    `Adds the platform files: the workflows, check configs and agent settings andy-intelligence keeps the same in every repo it manages. Opened by the andy-intelligence GitHub App when this repo was registered, from \`${source}\` at \`${sha.slice(0, 7)}\` (\`${ref}\`). Files already in the repo are left alone. It never merges on its own: Andy reviews and merges it, because it changes workflows and agent settings.`,
    section("Applied", plan.applied, "Nothing: every file the App may write is already here."),
    section("Differs: left unchanged", plan.differs, "Nothing."),
    section("Skipped", plan.skipped, "Nothing."),
    ...(plan.held.length === 0
      ? []
      : [
          [
            `### Left out: the App may not write workflows yet (${plan.held.length})`,
            "",
            `The App's installation on this repo hasn't accepted the \`workflows\` permission, so these are left out. Accept it on ${page}, then open the App's update PR in the project's settings → Platform files: it adds them.`,
            "",
            list(plan.held),
          ].join("\n"),
        ]),
    `### GitHub settings: report only\n\n${settingsReport(settings, repo)}`,
    baselinePrSections(ref),
  ];
  return `${parts.join("\n\n")}\n`;
}
