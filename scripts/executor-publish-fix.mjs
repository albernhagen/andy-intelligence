// Executor publish (ADR-0063), the `fix` subcommand (AI-443, ADR-0178) and its answers to review
// findings (AI-831, ADR-0293). Split out of executor-publish.mjs (AI-1101), which re-exports the
// names it exported.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neutralize } from "./executor-publish-body.mjs";
import {
  PublishRefused,
  REPO,
  RUN_ID,
  SHA,
  SYNC_BRANCH,
  applyChange,
  json,
  pushRef,
  repoGrant,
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

/**
 * The files the PR changes (AI-1471): its head against the commit it left the default branch at,
 * read here from git, never from the agent's job. None when git can't tell, so nothing is lifted.
 */
function prFilesOf({ env, git }) {
  try {
    const tip = `refs/remotes/origin/${env.DEFAULT_BRANCH}`;
    const base = git(["merge-base", tip, env.HEAD_SHA]).trim();
    const names = git(["diff", "--name-only", "-z", "--no-renames", base, env.HEAD_SHA]);
    return new Set(names.split("\0").filter((f) => f !== ""));
  } catch {
    return new Set();
  }
}

/**
 * The fix's push token. A changed workflow file (one its PR already changes) needs workflows
 * write (ADR-0643); without it GitHub refuses the push, so the fix stops with the page to accept it.
 */
async function fixToken({ env, fetchImpl, emit, entries }) {
  const workflows = workflowChanges(entries).length > 0;
  const grant = await repoGrant({ env, fetchImpl, emit, workflows });
  if (workflows && !grant.workflows) {
    throw new PublishRefused([
      `the fix changes a workflow file, and the GitHub App hasn't accepted workflows write on this repo: accept it on ${grant.acceptUrl ?? "the App's installation page"}, then run the fix again`,
    ]);
  }
  return grant.token;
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
  const prFiles = prFilesOf({ env, git });
  const refused = fixRefusals({ entries, profile, codeowners: owners, prFiles });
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
  const token = await fixToken({ env, fetchImpl, emit, entries });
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
