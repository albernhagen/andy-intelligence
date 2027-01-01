// Executor publish (ADR-0063), the `sync` subcommand (AI-72, ADR-0083). Split out of
// executor-publish.mjs (AI-1101), which re-exports `publishSync`.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentFileNotes,
  agentFilesComment,
  restoreAgentFiles,
  splitAgentFiles,
} from "./executor-publish-agent-files.mjs";
import {
  GitError,
  PublishRefused,
  REPO,
  RUN_ID,
  SHA,
  SYNC_BRANCH,
  applyChange,
  commentOnPr,
  pushRef,
  pushToken,
  unresolvedFiles,
} from "./executor-publish-git.mjs";
import {
  checkChange,
  parseRaw,
  protectedGlobs,
  toolingFiles,
  workflowChanges,
} from "./executor-publish-paths.mjs";

/** A branch name safe inside `refs/remotes/origin/<name>`. */
const DEFAULT_BRANCH = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** Refuses unexpected inputs, a checkout that moved and a merge commit that isn't on main. */
function checkSyncInputs({ env, git }) {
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
  if (!DEFAULT_BRANCH.test(env.DEFAULT_BRANCH ?? "")) reasons.push("unexpected default branch");
  if (reasons.length > 0) throw new PublishRefused(reasons);
  if (git(["rev-parse", "HEAD"]).trim() !== env.HEAD_SHA) {
    throw new PublishRefused(["the checkout isn't the PR head the run started from"]);
  }
  // MAIN_SHA comes from the job the agent ran in: only a commit really on the default branch may be
  // merged, or the push could carry another branch's workflow files (AI-1496, ADR-0744).
  try {
    const tip = `refs/remotes/origin/${env.DEFAULT_BRANCH}`;
    git(["merge-base", "--is-ancestor", env.MAIN_SHA, tip]);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    throw new PublishRefused(["the commit to merge isn't on the default branch"]);
  }
}

/**
 * AI-1575: says on the PR which edits to agent rules files were left out. After the push, which
 * stands whatever happens here: a failed comment is a warning, and the note is stored either way.
 */
async function sayLeftOut({ env, fetchImpl, emit, token, notes }) {
  const comment = agentFilesComment({ notes, runId: env.RUN_ID });
  if (comment === null) return;
  try {
    await commentOnPr({ env, fetchImpl, token, bodies: [comment] });
  } catch {
    emit("::warning title=claude-executor::Couldn't comment on the PR about its left-out edits.");
  }
}

/**
 * A sync run's publish (AI-72, ADR-0083). In the project checkout at the PR head (with history),
 * it repeats the executor's merge of the default branch commit, proves the result is the tree the
 * agent started from (MERGE_TREE), applies the agent's patch (its conflict resolutions and fixes
 * only) with the same path checks as a build, refuses leftover conflict markers, commits the merge
 * with both parents and pushes it as a fast forward of the PR branch. Never rebases or forces.
 * A merge that brings in workflow files from the default branch is pushed with workflows write
 * (AI-1496, ADR-0744); the agent's patch can't change one.
 */
export async function publishSync({ env, git, fetch: fetchImpl = globalThis.fetch, emit, output }) {
  checkSyncInputs({ env, git });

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
  // A workflow deleted on one side and changed on the other leaves no markers to refuse below.
  const workflows = conflicted.filter((p) => p.startsWith(".github/workflows/"));
  if (workflows.length > 0) {
    throw new PublishRefused(
      workflows.map((p) => `${p}: conflicts with the default branch; resolve it on the PR`),
    );
  }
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
  const changed = parseRaw(
    git(["diff-index", "--cached", "--raw", "-z", "--no-renames", base], scratch),
  );
  // AI-1575 (ADR-0792): an update from main states no reason for an agent rules file, so its own
  // edit to one that merged cleanly leaves the change, as a note. One in conflict is never
  // dropped: the path checks below judge it, and it stops for Andy.
  const inConflict = (path) => conflicted.includes(path);
  const { dropped, rest: entries } = splitAgentFiles(changed, null, inConflict);
  const notes = agentFileNotes({ git, gitEnv: scratch, base, dropped });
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
  restoreAgentFiles({ git, base, dropped });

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
  // What the push changes on the branch: GitHub takes a workflow file only with workflows write.
  const pushed = parseRaw(
    git(["diff-tree", "-r", "--raw", "-z", "--no-renames", env.HEAD_SHA, tree]),
  );
  const token = await pushToken({
    env,
    fetchImpl,
    emit,
    workflows: workflowChanges(pushed).length > 0,
    refusal: (page) =>
      `the GitHub App hasn't accepted workflows write: accept it at ${page}; the update from main is then tried again on its own, once a day (main changed workflow files)`,
  });
  pushRef({ env, git, emit, token, source: commit });
  output("branch", env.BRANCH);
  output("head_sha", commit);
  output("tooling_files", JSON.stringify(tooling));
  output("agent_file_notes", JSON.stringify(notes));
  await sayLeftOut({ env, fetchImpl, emit, token, notes });
  emit(
    `Pushed the merge to ${env.BRANCH}${conflicted.length ? ` (${conflicted.length} conflicted file(s) resolved)` : ""}.`,
  );
  return { branch: env.BRANCH, headSha: commit, conflicted, tooling };
}
