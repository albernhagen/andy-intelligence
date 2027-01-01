// Executor publish, Improve runs (AI-1189, ADR-0535): the weekly Improve task's agent edits the
// checkout for up to 3 fixes and returns each fix with the paths it changes. This splits the one
// change into one commit per fix, each on its own branch `improve/<runId>/<fix>` from the agent's
// base commit, and opens one PR per fix in the run's own repo. The control plane records each PR
// on the week's Improve run from the report (`improvePullRequests`).
//
// Same safety as the build's publish (executor-publish.mjs): the checkout is the agent's base
// commit, the change is applied as data and checked against the profile's denies, nothing from it
// runs, agent text reaches git and GitHub only as arguments or JSON bodies and is never printed,
// and the one repo token stays in memory. A kept path (CODEOWNERS) is published on a PR only Andy
// merges, as for a build (AI-873).
import {
  MAX_SUMMARY,
  defuseNoteLabels,
  demoteHeadings,
  neutralize,
} from "./executor-publish-body.mjs";
import {
  PublishRefused,
  REPO,
  RUN_ID,
  applyChange,
  json,
  pushRef,
  repoToken,
} from "./executor-publish-git.mjs";
import {
  checkChange,
  improveGlobs,
  keptChanges,
  parseRaw,
  toolingFiles,
} from "./executor-publish-paths.mjs";
import { readFileSync } from "node:fs";

/** Fixes one Improve run publishes at most (IMPROVE_RUN_LIMITS.problems in the contracts). */
export const IMPROVE_FIXES_MAX = 3;

/** The platform's own repo: a `platform` fix goes there (ADR-0520), so only its runs publish one. */
export const PLATFORM_REPO = "albernhagen/andy-intelligence";

/** The branch one fix goes to; `improveBranchOf` in packages/domain/src/improve-prs.ts reads it. */
export const improveBranch = (runId, fix) => `improve/${runId}/${fix}`;

/**
 * AI-1575 (ADR-0792): the run's catch-up of the agent rules files, published on
 * `improve/<runId>/agent-files` (`isAgentFilesBranch` in improve-prs.ts). It is no fix: it doesn't
 * count against the 3, and nothing measures it.
 */
export const AGENT_FILES_FIX = "agent-files";
const AGENT_FILES_TITLE = "Bring CLAUDE.md and AGENTS.md up to date";

const text = (v, max) =>
  typeof v === "string"
    ? v
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

/**
 * The agent rules template new managed projects start from; a PR changing it must answer its
 * `Catch-up:` line (AI-1219). Equal to AGENT_RULES_TEMPLATE in release-note-check.mjs (a test
 * holds them equal): that script imports packages/, which the publish job's sparse checkout lacks.
 */
export const AGENT_RULES_TEMPLATE = "template/AGENTS.md.template";

/** What a template fix's PR says when the agent gave no usable catch-up answer (AI-1229). */
export const CATCH_UP_FALLBACK = "none: Improve gave no answer, check before merging";

/** A catch-up.json id, as `CatchUpId` in packages/contracts/src/entities/catch-ups.ts. */
const CATCH_UP_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;

/**
 * The PR's `Catch-up:` value (AI-1229). "none" unless the fix changes the agent rules template;
 * then the agent's answer: one catch-up.json id, or "none: <reason>" with the reason cut to plain
 * words and punctuation (no markup, comment or label can ride on it), else the fixed fallback.
 * The release-note check still checks the id is in catch-up.json. Pure.
 */
export function improveCatchUp(fix, files) {
  if (!files.includes(AGENT_RULES_TEMPLATE)) return "none";
  const answer = text(fix?.catchUp, 200);
  if (CATCH_UP_ID.test(answer) && answer !== "none") return answer;
  const none = /^none\s*[:;,.\-–—]\s*(.*)$/i.exec(answer);
  const reason = (none?.[1] ?? "")
    .replace(/[^A-Za-z0-9 .,;'()-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);
  return /[A-Za-z0-9]{2}/.test(reason) ? `none: ${reason}` : CATCH_UP_FALLBACK;
}

/** Whether a changed path is one a fix lists: the path itself, or under a listed folder. */
export function listedBy(path, listed) {
  const dir = listed.replace(/\/+$/, "");
  return path === listed || path === dir || path.startsWith(`${dir}/`);
}

/**
 * Which fixes this run can publish, and which changed files go to each. A fix publishes when its
 * scope is `project`, or the run's repo is the platform's. Every changed file must belong to
 * exactly one publishable fix: a file no such fix lists, or one two fixes list, refuses the whole
 * change (the agent broke its procedure; nothing is pushed). A publishable fix that changed
 * nothing opens no PR. `agentFiles` (AI-1575), the catch-up of the agent rules files, is one more
 * change with a PR of its own; it may change Markdown files only. Pure.
 */
export function splitFixes(
  entries,
  fixes,
  { repo, platformRepo = PLATFORM_REPO, agentFiles = null },
) {
  const own = String(repo).toLowerCase() === String(platformRepo).toLowerCase();
  const plan = fixes.map((f, i) => ({
    fix: i + 1,
    title: text(f?.title, 120),
    publishable:
      (f?.scope === "project" || own) &&
      Array.isArray(f?.paths) &&
      f.paths.every((p) => typeof p === "string" && p !== ""),
    paths: Array.isArray(f?.paths) ? f.paths.filter((p) => typeof p === "string") : [],
    entries: [],
  }));
  if (Array.isArray(agentFiles?.paths)) {
    plan.push({
      fix: AGENT_FILES_FIX,
      title: AGENT_FILES_TITLE,
      publishable: true,
      paths: agentFiles.paths.filter((p) => typeof p === "string" && p !== ""),
      entries: [],
    });
  }
  const reasons = [];
  for (const e of entries) {
    const owners = plan.filter((p) => p.publishable && p.paths.some((l) => listedBy(e.path, l)));
    if (owners.length === 0) {
      reasons.push(`${e.path}: changed, but no fix this run can publish lists it`);
    } else if (owners.length > 1) {
      reasons.push(`${e.path}: listed by fixes ${owners.map((o) => o.fix).join(" and ")}`);
    } else if (owners[0].fix === AGENT_FILES_FIX && !/\.md$/i.test(e.path)) {
      reasons.push(`${e.path}: the agent rules files catch-up may change only Markdown files`);
    } else {
      owners[0].entries.push(e);
    }
  }
  return { plan, reasons };
}

/** The PR's title and description: a fixed release note, then the fix's own (untrusted) text. */
export function improvePullRequest({
  controlPlaneUrl,
  projectId,
  runId,
  model,
  fix,
  files,
  kept,
  tooling = [],
}) {
  const safe = (v, max) => defuseNoteLabels(demoteHeadings(neutralize(text(v, max))));
  const title = `Improve: ${text(fix?.title, 120) || "fix a repeated problem"}`.slice(0, 200);
  const code = (f) =>
    `\`${neutralize(f)
      .replace(/`/g, "'")
      .replace(/[\r\n]+/g, " ")}\``;
  const summary = [
    `**Problem:** ${safe(fix?.title, 120)}`,
    "",
    `**What the input showed:** ${safe(fix?.evidence, 1000)}`,
    "",
    `**The change:** ${safe(fix?.change, 500)}`,
    "",
    `**Expected signal:** ${safe(fix?.expectedSignal, 300)}`,
    "",
    "**Files:**",
    ...files.slice(0, 30).map((f) => `- ${code(f)}`),
  ]
    .join("\n")
    .slice(0, MAX_SUMMARY);
  const body = [
    "What changed: This project gets one fix for a problem that kept coming back in its agent tasks or reviews.",
    "How it works: The weekly Improve task picked the problem from what kept failing, made one change for it and opened this pull request; once merged, the platform measures whether the problem comes back less.",
    ...(kept.length > 0
      ? ["Needs you: Merge it if the change looks right; it changes owner-merge files."]
      : []),
    `Catch-up: ${improveCatchUp(fix, files)}`,
    "",
    ...(kept.length > 0
      ? [
          "> **Only Andy merges this PR: it changes kept paths (CODEOWNERS, ADR-0124).** Kept files:",
          ...kept.slice(0, 30).map((f) => `> - ${code(f)}`),
          "",
        ]
      : []),
    // Security review on PR 1117: flag dependency, install and toolchain files as the build does.
    ...(tooling.length > 0
      ? [
          "> **Changes tooling or dependency files: review before running this branch locally.** Tooling files:",
          ...tooling.slice(0, 30).map((f) => `> - ${code(f)}`),
          "",
        ]
      : []),
    `**Run:** \`${runId}\` · **Model:** ${text(model, 60)} · **Opened by** the weekly Improve task (ADR-0535); its week: ${controlPlaneUrl}/p/${projectId}/insights/improve. Agent text below is untrusted.`,
    "",
    "## Summary",
    "",
    summary,
    "",
    "## Risks",
    "",
    "The Improve agent wrote this change from the project's repeated problems, which other agents and reviews wrote: read the diff before merging. It changes only the files listed above.",
    ...(tooling.length > 0
      ? ["- **Changes tooling or dependency files:** see the warning above."]
      : []),
    "",
    "## How verified",
    "",
    "This repo's checks run on this PR. After it merges, the platform measures the expected signal where it can (a repeated review finding kind) and records a verdict.",
    "",
    `Agent-Run: ${runId}`,
  ].join("\n");
  return { title, body };
}

/** AI-1575: the title and description of the agent rules files' catch-up PR; agent text is flattened. */
export function agentFilesPullRequest({
  controlPlaneUrl,
  projectId,
  runId,
  model,
  summary,
  files,
}) {
  const code = (f) => `\`${neutralize(f).replace(/`/g, "'").replace(/\s+/g, " ")}\``;
  const said = defuseNoteLabels(demoteHeadings(neutralize(text(summary, 1000))));
  const body = [
    "What changed: The rules files that agents read are up to date again, and long descriptions in them moved to doc files.",
    "How it works: Tasks leave these files alone unless a rule or command changed; the weekly Improve task gathers the edits that were left out and brings the files up to date in this one pull request.",
    "Needs you: Merge it if no rule was lost or changed.",
    "Catch-up: none",
    "",
    `**Run:** \`${runId}\` · **Model:** ${text(model, 60)} · **Opened by** the weekly Improve task (ADR-0792); only Andy merges it. Project: ${controlPlaneUrl}/p/${projectId}. Agent text below is untrusted.`,
    "",
    "## Summary",
    "",
    said || "The run gave no summary: read the diff.",
    "",
    "**Files:**",
    ...files.slice(0, 30).map((f) => `- ${code(f)}`),
    "",
    "## Risks",
    "",
    "Every agent follows these files. The notes behind this change were written by other agent tasks, so read each changed rule and command before merging. Closing this pull request drops its notes.",
    "",
    "## How verified",
    "",
    "This repo's checks run on this PR. It may change only Markdown files.",
    "",
    `Agent-Run: ${runId}`,
  ].join("\n");
  return { title: AGENT_FILES_TITLE, body };
}

/** The title and description of one planned change: a fix, or the agent rules files' catch-up. */
function pullRequestFor({ env, p, kept, output }) {
  const about = {
    controlPlaneUrl: env.CONTROL_PLANE_URL,
    projectId: env.PROJECT_ID,
    runId: env.RUN_ID,
    model: env.MODEL,
    files: p.entries.map((e) => e.path),
  };
  return p.fix === AGENT_FILES_FIX
    ? agentFilesPullRequest({ ...about, summary: output.agentFiles.summary })
    : improvePullRequest({
        ...about,
        fix: output.fixes[p.fix - 1],
        kept,
        tooling: toolingFiles(p.entries),
      });
}

function parseReport(text) {
  try {
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
}

/** The result of a run whose inputs check out, or a refusal; null when the task failed. */
function readRun(env) {
  const reasons = [];
  if (!RUN_ID.test(env.RUN_ID ?? "")) reasons.push("unexpected run id");
  if (!REPO.test(env.REPO ?? "")) reasons.push("unexpected repository");
  if (!env.BASE || env.BASE !== env.DEFAULT_BRANCH) reasons.push("unexpected base branch");
  if (reasons.length > 0) throw new PublishRefused(reasons);
  const report = parseReport(env.REPORT);
  if (report?.status !== "succeeded") return null;
  const fixes = Array.isArray(report?.output?.fixes) ? report.output.fixes : [];
  if (fixes.length > IMPROVE_FIXES_MAX) {
    throw new PublishRefused([`${fixes.length} fixes; an Improve run publishes at most 3`]);
  }
  return { fixes, output: report.output };
}

function readOwners(file) {
  try {
    return file ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

/** One commit from `base` holding only the fix's files, taken from the whole change's tree. */
function commitFix({ git, base, full, entries, title, runId }) {
  git(["read-tree", base]);
  for (const e of entries) {
    const entry = git(["--literal-pathspecs", "ls-tree", "-z", full, "--", e.path]);
    const [mode, , sha] = (entry.split("\t")[0] ?? "").split(" ");
    if (entry && mode && sha) {
      git(["update-index", "--add", "--cacheinfo", `${mode},${sha},${e.path}`]);
    } else {
      git(["update-index", "--force-remove", "--", e.path]);
    }
  }
  const tree = git(["write-tree"]).trim();
  return git(["commit-tree", tree, "-p", base, "-m", title, "-m", `Agent-Run: ${runId}`]).trim();
}

async function openPr({ env, fetchImpl, token, branch, title, body }) {
  const pr = await json(
    await fetchImpl(`https://api.github.com/repos/${env.REPO}/pulls`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title, body, head: branch, base: env.BASE }),
    }),
    "opening the pull request",
  );
  return Number.isInteger(pr?.number) && pr.number > 0 ? pr.number : null;
}

/**
 * The Improve publish job. Env: PATCH, DELETED, PROFILE, CODEOWNERS (path or empty), RUN_ID,
 * REPO, BASE, DEFAULT_BRANCH, PROJECT_ID, MODEL, REPORT, CONTROL_PLANE_URL, the two
 * ACTIONS_ID_TOKEN_* variables. Outputs `pull_requests`: JSON `[{fix, number}]`, and
 * `agent_files_pull_request`: the number of the agent rules files' catch-up PR (AI-1575). A fix
 * whose push or PR fails is warned about and left out; the others still open.
 */
export async function publishImprove({
  env,
  git,
  fetch: fetchImpl = globalThis.fetch,
  emit,
  output,
}) {
  const result = readRun(env);
  output("pull_requests", "[]");
  if (result === null) {
    emit("The Improve task failed: nothing is published.");
    return { pullRequests: [] };
  }
  const { fixes, output: agentOutput } = result;
  git(["config", "user.name", "andy-intelligence-control[bot]"]);
  git(["config", "user.email", "andy-intelligence-control[bot]@users.noreply.github.com"]);
  applyChange({ env, git, index: true });
  const entries = parseRaw(git(["diff", "--cached", "--raw", "-z", "--no-renames"]));
  const profile = JSON.parse(readFileSync(env.PROFILE, "utf8"));
  const refused = checkChange(entries, improveGlobs(profile));
  if (refused.length > 0) throw new PublishRefused(refused);
  const { plan, reasons } = splitFixes(entries, fixes, {
    repo: env.REPO,
    agentFiles: agentOutput?.agentFiles,
  });
  if (reasons.length > 0) throw new PublishRefused(reasons);
  const owners = readOwners(env.CODEOWNERS);

  // The whole change as one tree; each fix's commit takes only its own files from it.
  const full = git(["write-tree"]).trim();
  const base = git(["rev-parse", "HEAD"]).trim();
  const toOpen = plan.filter((p) => p.publishable && p.entries.length > 0);
  for (const p of plan.filter((x) => !toOpen.includes(x))) {
    emit(`Fix ${p.fix}: ${p.publishable ? "changed no file" : "goes to another repo"}, no PR.`);
  }
  if (toOpen.length === 0) return { pullRequests: [] };
  const token = await repoToken({ env, fetchImpl, emit });
  const opened = [];
  for (const p of toOpen) {
    const branch = improveBranch(env.RUN_ID, p.fix);
    try {
      const kept = keptChanges(p.entries, owners);
      const { title, body } = pullRequestFor({ env, p, kept, output: agentOutput });
      const commit = commitFix({ git, base, full, entries: p.entries, title, runId: env.RUN_ID });
      pushRef({ env: { ...env, BRANCH: branch }, git, emit, token, source: commit });
      const number = await openPr({ env, fetchImpl, token, branch, title, body });
      if (number) {
        if (p.fix === AGENT_FILES_FIX) output("agent_files_pull_request", String(number));
        else opened.push({ fix: p.fix, number });
        emit(`Fix ${p.fix}: opened PR #${number}${kept.length > 0 ? " (Andy merges)" : ""}.`);
      }
    } catch (err) {
      const why = text(err?.message, 300).replace(/::/g, ": :");
      emit(`::warning title=claude-executor::Fix ${p.fix} not published: ${why}`);
    }
  }
  output("pull_requests", JSON.stringify(opened));
  return { pullRequests: opened };
}
