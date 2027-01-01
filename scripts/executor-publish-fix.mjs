// Executor publish (ADR-0063), the `fix` subcommand (AI-443, ADR-0178) and its answers to review
// findings (AI-831, ADR-0293). Split out of executor-publish.mjs (AI-1101), which re-exports the
// names it exported.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ONLY_AGENT_FILES,
  agentFileNotes,
  agentFilesComment,
  restoreAgentFiles,
  splitAgentFiles,
} from "./executor-publish-agent-files.mjs";
import { neutralize } from "./executor-publish-body.mjs";
import {
  PublishRefused,
  REPO,
  RUN_ID,
  SHA,
  SYNC_BRANCH,
  applyChange,
  commentOnPr,
  pushRef,
  pushToken,
  repoToken,
} from "./executor-publish-git.mjs";
import { fixRefusals, parseRaw, toolingFiles, workflowChanges } from "./executor-publish-paths.mjs";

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

/** The fix agent's result from its report (unchecked JSON); null when it can't be read. */
function fixOutput(reportText) {
  try {
    return JSON.parse(reportText ?? "")?.output ?? null;
  } catch {
    return null;
  }
}

/** The fix agent's replies from its report, checked and capped; [] when there are none. */
export function fixReplies(reportText) {
  const replies = fixOutput(reportText)?.replies;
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
 * The commit the PR left the default branch at and the files it changes since (AI-1471), read here
 * from git, never from the agent's job. None when git can't tell, so nothing is lifted.
 */
function prScope({ env, git }) {
  try {
    const tip = `refs/remotes/origin/${env.DEFAULT_BRANCH}`;
    const base = git(["merge-base", tip, env.HEAD_SHA]).trim();
    const names = git(["diff", "--name-only", "-z", "--no-renames", base, env.HEAD_SHA]);
    return { base, prFiles: new Set(names.split("\0").filter((f) => f !== "")) };
  } catch {
    return { base: null, prFiles: new Set() };
  }
}

/**
 * AI-1575: whether the staged file is exactly what it was where the PR left the default branch (or
 * absent in both), so the fix takes the PR's edit back out. That needs no stated reason.
 */
function undoesPrEdit({ git, gitEnv, base, path }) {
  if (base === null) return false;
  const blob = (spec) => {
    try {
      return git(["rev-parse", "-q", "--verify", spec], gitEnv).trim();
    } catch {
      return null;
    }
  };
  return blob(`:${path}`) === blob(`${base}:${path}`);
}

/**
 * A fix run's publish (AI-443, ADR-0178). On a build's branch or, since AI-1143 (ADR-0560), a
 * session's PR branch. In the project checkout at the PR head the agent started from, it checks the agent's patch (`fixRefusals`:
 * an owner-merge file only when the PR already changes it; in a scratch index first; an empty
 * change is refused), applies it, commits it on top of that head and pushes
 * it as a fast forward of the PR branch. Never rebases or forces; runs none of the change.
 */
export async function publishFix({ env, git, fetch: fetchImpl = globalThis.fetch, emit, output }) {
  const reasons = [];
  // AI-1143 (ADR-0560): a build's agent/ branch or a session's PR branch (claude/<name>,
  // <KEY>/<name>), the list a sync pushes to; the context job checks the ticket key.
  const branch = env.BRANCH ?? "";
  if (!SYNC_BRANCH.test(branch) || branch.includes("..") || branch.endsWith(".lock")) {
    reasons.push("unexpected branch name");
  }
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
    await commentOnPr({ env, fetchImpl, token, headSha: env.HEAD_SHA, bodies: [body] });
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
  const changed = parseRaw(
    git(["diff-index", "--cached", "--raw", "-z", "--no-renames", env.HEAD_SHA], scratch),
  );
  const { base, prFiles } = prScope({ env, git });
  // AI-1575 (ADR-0792): edits to agent rules files with no stated reason leave the change, as notes.
  const {
    stated,
    dropped,
    rest: entries,
  } = splitAgentFiles(
    changed,
    fixOutput(env.REPORT),
    (path) => prFiles.has(path) && undoesPrEdit({ git, gitEnv: scratch, base, path }),
  );
  if (dropped.length > 0 && entries.length === 0) throw new PublishRefused([ONLY_AGENT_FILES]);
  const notes = agentFileNotes({ git, gitEnv: scratch, base: env.HEAD_SHA, dropped });
  const profile = JSON.parse(readFileSync(env.PROFILE, "utf8"));
  let owners;
  try {
    owners = env.CODEOWNERS ? readFileSync(env.CODEOWNERS, "utf8") : "";
  } catch {
    owners = "";
  }
  const refused = fixRefusals({ entries, profile, codeowners: owners, prFiles });
  if (refused.length > 0) throw new PublishRefused(refused);
  // Allowed but flagged, as for a build (ADR-0063): the run records them and the gate vetoes them.
  const tooling = toolingFiles(entries);
  applyChange({ env, git, index: true });
  restoreAgentFiles({ git, base: env.HEAD_SHA, dropped });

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
  // A changed workflow file is one the PR already changes (`fixRefusals`).
  const token = await pushToken({
    env,
    fetchImpl,
    emit,
    workflows: workflowChanges(entries).length > 0,
    refusal: (page) =>
      `the fix changes a workflow file, and the GitHub App hasn't accepted workflows write on this repo: accept it on ${page}, then finish the fix on the PR`,
  });
  const bodies = [
    ...(replies.length > 0 ? [answersComment({ replies, runId: env.RUN_ID, commit })] : []),
    agentFilesComment({ stated, notes, runId: env.RUN_ID }),
  ].filter((b) => b !== null);
  if (bodies.length > 0) {
    await commentOnPr({ env, fetchImpl, token, headSha: env.HEAD_SHA, bodies });
  }
  pushRef({ env, git, emit, token, source: commit });
  output("branch", env.BRANCH);
  output("head_sha", commit);
  output("tooling_files", JSON.stringify(tooling));
  output("agent_file_notes", JSON.stringify(notes));
  emit(`Pushed the fix to ${env.BRANCH}.`);
  return { branch: env.BRANCH, headSha: commit, tooling };
}
