#!/usr/bin/env node
// Executor publish (ADR-0063): the build run's `publish` job runs this from the platform's own
// checkout (never the project's). In the project checkout at the agent's base commit it applies
// the agent's patch, refuses the profile's denied paths (kept paths go on a PR only Andy merges,
// AI-873), gets the run's one repo token (with workflows write when the change has a workflow
// file and the App accepted it, else those files are held, AI-1281), commits, pushes
// `agent/<KEY>/<run>` and opens the PR. The patch, the agent's report and the ticket title are
// untrusted: they go to git and GitHub only as arguments, files or JSON bodies, never through a
// shell, and are never printed. The token is masked, kept in memory and passed to git through
// GIT_CONFIG_* env (not argv).
//
// AI-1101: the helpers live beside this file (executor-publish-paths, -body, -git, -sync, -fix);
// this file keeps the `publish` job and the command line, and re-exports every helper name it
// exported before the split, so importers keep using this path.
//
// Usage: executor-publish.mjs publish | sync | fix | improve | install-drift | drop-placeholders
//   improve (AI-1189, ADR-0535): executor-publish-improve.mjs, one branch and PR per fix.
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
//   ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, GITHUB_OUTPUT, PREVIEWS
//   ("true": the PR opens as draft unless the change gets no preview; AI-881, AI-1171) and
//   PACKAGES (JSON, may be empty): what the package job added, named in the PR (AI-1437).
//   Writes outputs `branch`, `tooling_files` (JSON array) and, when a PR opened, `pull_request`.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePackages } from "./executor-deps.mjs";
import { pullRequest } from "./executor-publish-body.mjs";
import { publishFix } from "./executor-publish-fix.mjs";
import { publishImprove } from "./executor-publish-improve.mjs";
import {
  BRANCH,
  PublishRefused,
  REPO,
  RUN_ID,
  applyChange,
  gitRunner,
  json,
  pushRef,
  repoGrant,
} from "./executor-publish-git.mjs";
import {
  checkChange,
  deniedGlobs,
  dropSandboxPlaceholders,
  getsPreview,
  installDrift,
  keptChanges,
  parseRaw,
  toolingFiles,
  workflowChanges,
} from "./executor-publish-paths.mjs";
import { publishSync } from "./executor-publish-sync.mjs";

export {
  MAX_BODY,
  MAX_KEPT_LISTED,
  MAX_SUMMARY,
  PR_SECTION_HEADINGS,
  RELEASE_NOTE_CAPS,
  codeNames,
  defuseNoteLabels,
  demoteHeadings,
  neutralize,
  plainWords,
  pullRequest,
  releaseNoteBlock,
  selfReview,
} from "./executor-publish-body.mjs";
export {
  ANSWERS_MARKER,
  REPLY_LIMITS,
  answersComment,
  fixReplies,
  publishFix,
} from "./executor-publish-fix.mjs";
export {
  GitError,
  PublishRefused,
  applyChange,
  deletedPaths,
  gitRunner,
  unresolvedFiles,
} from "./executor-publish-git.mjs";
export {
  INSTALL_INPUT_GLOBS,
  MAX_CHANGED_FILES,
  SANDBOX_PLACEHOLDERS,
  TOOLING_GLOBS,
  WORKFLOW_GLOBS,
  checkChange,
  deniedGlobs,
  dropSandboxPlaceholders,
  globToRegExp,
  installDrift,
  keptChanges,
  keptGlobs,
  parseRaw,
  protectedGlobs,
  sandboxPlaceholders,
  toolingFiles,
  workflowChanges,
} from "./executor-publish-paths.mjs";
export { publishSync } from "./executor-publish-sync.mjs";
export {
  IMPROVE_FIXES_MAX,
  improveBranch,
  improvePullRequest,
  publishImprove,
  splitFixes,
} from "./executor-publish-improve.mjs";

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

/**
 * AI-1281 (ADR-0643): the run's one push grant. GitHub takes a workflow file only with workflows
 * write, which the grant carries when the App's installation accepted it. Otherwise the workflow
 * files are held: `holdBack` unstages them before each commit, the rest is pushed, and the PR
 * names them and the installation page. A change of only workflow files is refused.
 */
async function workflowGrant({ env, git, fetchImpl, emit, entries }) {
  const staged = () => git(["diff", "--cached", "--name-only"]).trim() !== "";
  const workflows = workflowChanges(entries);
  const grant = await repoGrant({ env, fetchImpl, emit, workflows: workflows.length > 0 });
  const held = workflows.length > 0 && !grant.workflows ? workflows : [];
  const holdBack = () => {
    if (held.length > 0) git(["--literal-pathspecs", "reset", "-q", "--", ...held]);
  };
  holdBack();
  if (held.length > 0) {
    if (!staged()) {
      throw new PublishRefused([
        `every change is a workflow file, and the GitHub App hasn't accepted workflows write on this repo: accept it on ${grant.acceptUrl ?? "the App's installation page"}, then run the build again`,
      ]);
    }
    emit(`Held ${held.length} workflow file(s): the GitHub App lacks workflows write.`);
  }
  return { grant, held, holdBack, staged };
}

/**
 * AI-1437 (ADR-0707): the packages the package job added for this build, for the PR description:
 * those whose `package.json` the change touches (one already in the repo changed nothing).
 */
function addedPackages(text, entries) {
  if (!text) return [];
  const paths = new Set(entries.map((e) => e.path));
  return parsePackages(text).filter((p) =>
    paths.has(p.workspace === "." ? "package.json" : `${p.workspace}/package.json`),
  );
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
  // AI-873 (ADR-0413): kept paths the profile doesn't deny go on a PR the gate holds for Andy.
  const refused = checkChange(entries, deniedGlobs(profile));
  if (refused.length > 0) throw new PublishRefused(refused);
  const tooling = toolingFiles(entries);
  const draft = env.PREVIEWS === "true" && getsPreview(entries);
  const job = { env, git, fetchImpl, emit };
  const { grant, held, holdBack, staged } = await workflowGrant({ ...job, entries });
  const kept = keptChanges(entries, owners).filter((p) => !held.includes(p));
  if (kept.length > 0) emit(`Changes ${kept.length} kept path(s): only Andy merges the PR.`);

  const message = `${env.TICKET_KEY}: ${env.TICKET_TITLE}`.replace(/[\r\n]+/g, " ").slice(0, 250);
  const trailer = `Agent-Run: ${env.RUN_ID}`;
  const tests = Array.isArray(report?.output?.failingTestFiles)
    ? report.output.failingTestFiles.filter((f) => typeof f === "string" && f !== "")
    : [];
  if (tests.length > 0) {
    // Bug tickets: the failing test in its own commit first. Literal: no pathspec magic.
    git(["reset", "-q"]);
    try {
      git(["--literal-pathspecs", "add", "--", ...tests]);
    } catch {
      emit("Some failingTestFiles aren't in the change; committing what is.");
    }
    holdBack();
    if (staged()) git(["commit", "-q", "-m", `${message}: failing test`, "-m", trailer]);
    git(["add", "-A"]);
    holdBack();
  }
  if (staged()) git(["commit", "-q", "-m", message, "-m", trailer]);

  pushRef({ env, git, emit, token: grant.token, source: "HEAD" });
  output("branch", env.BRANCH);
  output("tooling_files", JSON.stringify(tooling));
  emit(`Pushed ${env.BRANCH}.`);

  // AI-1437: a build that stopped for packages runs again with them; that one opens the PR.
  const stopped = (report?.output?.neededPackages?.length ?? 0) > 0;
  if (report?.status !== "succeeded" || stopped) {
    emit(
      stopped
        ? "The agent stopped for npm packages: branch kept, no pull request."
        : "The agent failed: branch kept for Andy, no pull request.",
    );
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
    held: { files: held, acceptUrl: grant.acceptUrl },
    packages: addedPackages(env.PACKAGES, entries),
  });
  const opened = await json(
    await fetchImpl(`https://api.github.com/repos/${env.REPO}/pulls`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${grant.token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
      },
      // AI-881: on a project with previews the PR opens as draft; the control plane marks it
      // ready when its preview check passes. Set by the workflow (`PREVIEWS`, AI-1171); absent:
      // as before. A change preview.yml skips (docs, infra, Markdown only) gets no preview and
      // so no check: it opens ready, or it would wait as a draft for ever.
      body: JSON.stringify({
        ...pr,
        head: env.BRANCH,
        base: env.BASE,
        ...(draft ? { draft: true } : {}),
      }),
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
  const jobs = { publish, sync: publishSync, fix: publishFix, improve: publishImprove };
  if (!Object.hasOwn(jobs, command)) {
    throw new Error(
      "usage: executor-publish.mjs publish | sync | fix | improve | install-drift | drop-placeholders",
    );
  }
  try {
    await jobs[command]({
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
