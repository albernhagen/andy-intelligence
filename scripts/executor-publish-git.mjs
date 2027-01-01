// Executor publish (ADR-0063), git and GitHub plumbing shared by publish, sync and fix: the
// input checks, refusals, the git runner, the run's repo token, the push and applying the agent's
// change. The token is masked, kept in memory and passed to git through GIT_CONFIG_* env (not
// argv). Split out of executor-publish.mjs (AI-1101), which re-exports the names it exported.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { MAX_CHANGED_FILES } from "./executor-publish-paths.mjs";

export const BRANCH = /^agent\/[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9-]{1,64}$/;
/**
 * A sync may also push to a session's PR branch (AI-715): `claude/<name>` or `<KEY>/<name>`; so may a fix
 * (AI-1143, ADR-0560), whose `<KEY>/` the context job checks against the run's ticket.
 * The control plane (`SYNC_BRANCH` in packages/domain/src/sync-runs.ts) and the context job check
 * the same list.
 */
export const SYNC_BRANCH =
  /^(agent\/[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9-]{1,64}|claude\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}|[A-Z][A-Z0-9]{0,9}-[0-9]{1,9}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
export const RUN_ID = /^[A-Za-z0-9-]{1,64}$/;
export const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const SHA = /^[0-9a-f]{40}$/;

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
        // AI-1496: a refused push's URL and refs would push GitHub's reason past the 200
        // characters the ticket keeps.
        .replace(/^To \S+\n/m, "")
        .replace(/^( *! \[[^\]\n]*\]) +\S+ -> \S+/gm, "$1")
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

export async function json(res, what) {
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300).replace(/[\r\n]+/g, " ");
    throw new Error(`${what} returned HTTP ${res.status}: ${text}`);
  }
  return res.json();
}

/** The run's one repo token from the control plane (ADR-0063), masked in the log. */
export async function repoToken({ env, fetchImpl, emit }) {
  return (await repoGrant({ env, fetchImpl, emit })).token;
}

/**
 * The run's one push grant (ADR-0063). `workflows` (AI-1281): the change touches a workflow file,
 * so the control plane adds workflows write when the App's installation accepted it; otherwise
 * `workflows` is false and `acceptUrl` names the installation page (an https GitHub URL or null).
 */
export async function repoGrant({ env, fetchImpl, emit, workflows = false }) {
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
  const granted = await json(
    await fetchImpl(`${env.CONTROL_PLANE_URL}/github/token`, {
      method: "POST",
      headers: { authorization: `Bearer ${oidc}`, "content-type": "application/json" },
      body: JSON.stringify({ runId: env.RUN_ID, ...(workflows ? { workflows: true } : {}) }),
    }),
    "POST /github/token",
  );
  const token = granted?.token;
  if (typeof token !== "string" || token === "")
    throw new Error("POST /github/token gave no token");
  emit(`::add-mask::${token}`);
  const url = granted?.acceptUrl;
  return {
    token,
    workflows: workflows && granted?.workflows === true,
    acceptUrl: typeof url === "string" && url.startsWith("https://github.com/") ? url : null,
  };
}

/**
 * The token of a push that can't leave its workflow files out (a fix's commit, a sync's merge).
 * With `workflows` it needs workflows write (ADR-0643, ADR-0744): when the App's installation
 * hasn't accepted it, refused with `refusal(page to accept it on)`.
 */
export async function pushToken({ env, fetchImpl, emit, workflows, refusal }) {
  const grant = await repoGrant({ env, fetchImpl, emit, workflows });
  if (workflows && !grant.workflows) {
    throw new PublishRefused([refusal(grant.acceptUrl ?? "the App's installation page")]);
  }
  return grant.token;
}

/**
 * Pushes `source` to the run's branch. Never forced: GitHub refuses a push that isn't a fast
 * forward, so a branch that moved meanwhile is never overwritten. The credential goes to git
 * through GIT_CONFIG_* env, not argv.
 */
export function pushRef({ env, git, emit, token, source }) {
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

/**
 * Posts each of `bodies` as a comment on the run's open PR. Refused unless exactly one open PR has
 * the run's branch as its head and, with `headSha`, that head is still the one the fix started from.
 */
export async function commentOnPr({ env, fetchImpl, token, headSha = null, bodies }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
  };
  const repo = `https://api.github.com/repos/${env.REPO}`;
  const head = encodeURIComponent(`${env.REPO.split("/")[0]}:${env.BRANCH}`);
  const prs = await json(
    await fetchImpl(`${repo}/pulls?state=open&head=${head}`, { headers }),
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
  if (headSha !== null && open[0]?.head?.sha !== headSha) {
    throw new PublishRefused(["the PR was pushed to while the fix ran"]);
  }
  for (const body of bodies) {
    await json(
      await fetchImpl(`${repo}/issues/${open[0].number}/comments`, {
        method: "POST",
        headers,
        body: JSON.stringify({ body }),
      }),
      "posting the comment",
    );
  }
}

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
