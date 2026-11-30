// The steps `onboard` runs after writing the files, so an existing repo needs no follow-up by hand
// (AI-410): the reviewer token secret first (the baseline PR's review checks need it), what CI
// needs in an existing package.json, the baseline PR (its URL printed), its checks, one merge
// prompt, then apply and check. Pure where it can be; GitHub, the terminal and the clock are
// passed in so tests can fake them.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export const TOKEN_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";
/** macOS Keychain item that keeps the reviewer token for the next onboard (service, account). */
export const KEYCHAIN = { service: "andy-baseline", account: TOKEN_SECRET };
/** A `claude setup-token` token: also what makes it safe to quote for `security -i`. */
const TOKEN_SHAPE = /^sk-ant-[A-Za-z0-9_-]{20,}$/;

/** The scripts CI runs (platform/actions/ci-check), and what each can be inferred from. */
const CI_SCRIPTS = [
  ["lint", "eslint", "eslint ."],
  ["typecheck", "typescript", "tsc --noEmit"],
  ["test", "vitest", "vitest run"],
  ["build", null, null],
];

/**
 * What an existing repo (its own package.json, no starter) needs for the baseline's CI and hooks:
 * `added` is what this fills in (packageManager, .nvmrc, scripts inferred from a dev dependency,
 * lefthook, coverage), `missing` what only Andy can (e.g. a build script). `packageJson` is the new
 * text, or null when unchanged. `starter` is the starter package.json (parsed) and `.nvmrc` text.
 */
export function repoReadiness(pkgText, exists, starter) {
  const pkg = JSON.parse(pkgText);
  const added = [];
  const missing = [];
  const writes = [];
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const devDep = (name, version) => {
    pkg.devDependencies = { ...pkg.devDependencies, [name]: version };
    deps[name] = version;
    added.push(`devDependency ${name}@${version}`);
  };

  if (!pkg.packageManager) {
    pkg.packageManager = starter.pkg.packageManager;
    added.push(`packageManager ${pkg.packageManager}`);
  } else if (!pkg.packageManager.startsWith("pnpm@")) {
    missing.push(`packageManager is ${pkg.packageManager}: CI installs with pnpm`);
  }
  if (!exists(".nvmrc")) {
    writes.push({ path: ".nvmrc", content: starter.nvmrc });
    added.push(".nvmrc");
  }
  pkg.scripts = { ...pkg.scripts };
  for (const [name, dep, command] of CI_SCRIPTS) {
    if (pkg.scripts[name]) continue;
    if (dep && deps[dep]) {
      pkg.scripts[name] = command;
      added.push(`script ${name}: ${command}`);
    } else {
      missing.push(`script ${name}: CI runs \`pnpm ${name}\``);
    }
  }
  if (!deps.lefthook) devDep("lefthook", starter.pkg.devDependencies.lefthook);
  if (!pkg.scripts.prepare) {
    pkg.scripts.prepare = starter.pkg.scripts.prepare;
    added.push(`script prepare: ${pkg.scripts.prepare}`);
  } else if (!pkg.scripts.prepare.includes("lefthook")) {
    missing.push("script prepare: add `lefthook install` so the git hooks install");
  }
  if (!deps["@vitest/coverage-v8"]) {
    if (deps.vitest) devDep("@vitest/coverage-v8", deps.vitest);
    else missing.push("vitest and @vitest/coverage-v8: CI runs `pnpm test --coverage`");
  }

  const indent = /^([ \t]+)"/m.exec(pkgText)?.[1] ?? 2;
  const text = `${JSON.stringify(pkg, null, indent)}\n`;
  return { packageJson: text === pkgText ? null : text, writes, added, missing };
}

/** The open PR from `branch`, as { number, url, sha }, or null. */
export function openPr(api, repo, branch) {
  const owner = repo.split("/")[0];
  const res = api("GET", `repos/${repo}/pulls?state=open&head=${owner}:${branch}`);
  if (res.status !== 200) throw new Error(`list ${repo} PRs: HTTP ${res.status}`);
  const pr = res.data?.[0];
  return pr ? { number: pr.number, url: pr.html_url, sha: pr.head.sha } : null;
}

/** Opens a PR to the default branch: { number, url, sha }. */
export function createPr(api, repo, { head, title, body }) {
  const info = api("GET", `repos/${repo}`);
  if (info.status !== 200) throw new Error(`read ${repo}: HTTP ${info.status}`);
  const res = api("POST", `repos/${repo}/pulls`, {
    title,
    head,
    base: info.data.default_branch,
    body,
  });
  if (res.status !== 201) throw new Error(`open PR on ${repo}: HTTP ${res.status}`);
  return { number: res.data.number, url: res.data.html_url, sha: res.data.head.sha };
}

const BAD = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure"]);

/** Check runs on a commit as { pending, failed (names), total }. Skipped and neutral pass. */
export function summarizeChecks(runs) {
  const pending = runs.filter((r) => r.status !== "completed").length;
  const failed = runs.filter((r) => r.status === "completed" && BAD.has(r.conclusion));
  return { pending, failed: failed.map((r) => r.name).sort(), total: runs.length };
}

function checkRuns(api, repo, sha) {
  const runs = [];
  for (let page = 1; page <= 5; page++) {
    const res = api("GET", `repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
    if (res.status !== 200)
      throw new Error(`read checks on ${sha.slice(0, 7)}: HTTP ${res.status}`);
    runs.push(...res.data.check_runs);
    if (res.data.check_runs.length < 100) return runs;
  }
  throw new Error(`over 500 check runs on ${sha.slice(0, 7)}: too many to judge here`);
}

/**
 * Waits until every check run on the PR's head has finished: { ok, failed, total }. Workflows
 * register their runs at different moments, so a green result counts only once it has held, with
 * no new run, for `settleMs` (security review on PR #483). None after `quietMs`: total 0, which
 * the caller treats as unverified, never as passed.
 */
export async function waitForChecks(api, repo, sha, io, limits = {}) {
  const {
    everyMs = 15_000,
    settleMs = 60_000,
    quietMs = 120_000,
    timeoutMs = 45 * 60_000,
  } = limits;
  const start = io.now();
  let said = "";
  let green = null; // { since, total } while every run so far has passed
  for (;;) {
    const s = summarizeChecks(checkRuns(api, repo, sha));
    const done = s.total > 0 && s.pending === 0;
    if (done && s.failed.length > 0) return { ok: false, failed: s.failed, total: s.total };
    if (done) {
      if (green?.total !== s.total) green = { since: io.now(), total: s.total };
      if (io.now() - green.since >= settleMs) return { ok: true, failed: [], total: s.total };
    } else {
      green = null;
    }
    if (s.total === 0 && io.now() - start >= quietMs) return { ok: false, failed: [], total: 0 };
    if (io.now() - start >= timeoutMs)
      throw new Error(`checks still running after ${timeoutMs / 60_000} min`);
    const line = `checks: ${s.total - s.pending}/${s.total} done`;
    if (line !== said) io.log(`  ${line}`);
    said = line;
    await io.sleep(everyMs);
  }
}

/** The PR head's commit, for the merge prompt: "<sha7> <subject> (<author>)". */
export function headLine(api, repo, sha) {
  const res = api("GET", `repos/${repo}/commits/${sha}`);
  if (res.status !== 200)
    throw new Error(`read ${repo} commit ${sha.slice(0, 7)}: HTTP ${res.status}`);
  const subject = String(res.data.commit?.message ?? "").split("\n")[0];
  const who = res.data.author?.login ?? res.data.commit?.author?.name ?? "unknown";
  return `${sha.slice(0, 7)} ${subject} (${who})`;
}

/** Squash-merges the PR; true when merged. */
export function mergePr(api, repo, pr) {
  const res = api("PUT", `repos/${repo}/pulls/${pr.number}/merge`, {
    merge_method: "squash",
    sha: pr.sha,
  });
  return res.status === 200 && res.data?.merged === true;
}

/** Waits until the PR is merged (true) or closed unmerged (false). */
export async function waitForMerge(api, repo, number, io, limits = {}) {
  const { everyMs = 20_000, timeoutMs = 2 * 60 * 60_000 } = limits;
  const start = io.now();
  for (;;) {
    const res = api("GET", `repos/${repo}/pulls/${number}`);
    if (res.status !== 200) throw new Error(`read PR #${number}: HTTP ${res.status}`);
    if (res.data.merged) return true;
    if (res.data.state === "closed") return false;
    if (io.now() - start >= timeoutMs)
      throw new Error("the PR hasn't merged; run onboard again after it does");
    await io.sleep(everyMs);
  }
}

/**
 * The baseline PR, to merged: its URL, its checks, then one merge prompt naming the head commit
 * (else wait for a merge on GitHub). False when it can't merge yet (failing checks, or closed);
 * onboard again picks up at the open PR. `cli` is the command prefix it prints.
 */
export async function landPr(api, repo, pr, io, cli) {
  io.log(`\nBaseline PR: ${pr.url}\nWaiting for its checks...`);
  const checks = await waitForChecks(api, repo, pr.sha, io, io.limits);
  if (checks.failed.length) {
    io.log(`Checks failed: ${checks.failed.join(", ")}`);
    io.log(`Fix them on the PR (${pr.url}), then run \`${cli} onboard ${repo}\` again.`);
    return false;
  }
  if (checks.ok && io.interactive) {
    // The answer approves whatever the head is now, so show it (security review on PR #483).
    io.log(`All ${checks.total} checks passed on ${headLine(api, repo, pr.sha)}.`);
    const answer = await io.ask(`Merge ${pr.url} at that commit now (squash)? [y/N] `);
    if (/^y/i.test(answer.trim())) {
      if (mergePr(api, repo, pr)) return true;
      io.log("GitHub refused the merge (see the PR).");
    }
  } else if (!checks.ok) {
    io.log("No checks ran on the PR, so it isn't offered for merging here: look at it first.");
  }
  io.log(`Waiting for ${pr.url} to merge (Ctrl-C stops; onboard again resumes here)...`);
  const merged = await waitForMerge(api, repo, pr.number, io, io.limits);
  if (!merged) io.log(`${pr.url} was closed without merging.`);
  return merged;
}

/** onboard's exit code: apply's or check's failure, else 1 while a token step lacks a token. */
export function onboardExit({ applied, checked, token, agent }) {
  if (applied) return applied;
  if (checked) return checked;
  return token === "missing" || agent === "missing" ? 1 : 0;
}

/**
 * A lazy source of the Claude token, asked for at most once per run, without it reaching argv,
 * the screen or a chat: $CLAUDE_CODE_OAUTH_TOKEN, else the macOS Keychain item, else `claude
 * setup-token` and a hidden prompt (then offers to keep it in the Keychain). Resolves to the
 * token, or null when there is none and no terminal to ask.
 */
export function tokenSource(io) {
  let pending = null;
  const load = async () => {
    let token = io.env[TOKEN_SECRET]?.trim() || null;
    let from = "$" + TOKEN_SECRET;
    if (!token && io.platform === "darwin") {
      token = io.keychainRead();
      from = "your macOS Keychain";
    }
    if (token) {
      if (!TOKEN_SHAPE.test(token))
        throw new Error(`the token from ${from} isn't a Claude token (sk-ant-…)`);
      io.log(`Claude token: from ${from}`);
      return token;
    }
    if (!io.interactive) return null;
    io.log("The review checks and agent runs need a Claude token. Running `claude setup-token`:");
    if (!io.setupToken())
      throw new Error("`claude setup-token` failed; is Claude Code installed and on PATH?");
    token = (
      await io.askHidden("Paste the token it printed (hidden; it goes only to gh secret set): ")
    ).trim();
    if (!TOKEN_SHAPE.test(token)) throw new Error("that isn't a Claude token (sk-ant-…)");
    if (io.platform === "darwin") {
      const keep = await io.ask(
        "Keep it in your macOS Keychain so the next onboard needs nothing? [Y/n] ",
      );
      if (!/^n/i.test(keep.trim())) io.keychainWrite(token);
    }
    return token;
  };
  return () => (pending ??= load());
}

const noToken = (repo, where) =>
  `${repo}: ${where} ${TOKEN_SECRET} missing, and no terminal to ask for it. Set $${TOKEN_SECRET} and run onboard again.`;

/**
 * The reviewer token as a repo secret (the review agents run on PR branches, so they read the
 * repo secret). Already set → nothing. Returns "present", "set" or "missing".
 */
export async function ensureReviewerToken(api, repo, io, token = tokenSource(io)) {
  const res = api("GET", `repos/${repo}/actions/secrets/${TOKEN_SECRET}`);
  if (res.status === 200) {
    io.log(`${repo}: secret ${TOKEN_SECRET} already set`);
    return "present";
  }
  if (res.status !== 404)
    throw new Error(`read ${repo} secret ${TOKEN_SECRET}: HTTP ${res.status}`);
  const value = await token();
  if (!value) {
    io.log(noToken(repo, "secret"));
    return "missing";
  }
  io.setSecret(repo, TOKEN_SECRET, value);
  io.log(`${repo}: set secret ${TOKEN_SECRET}`);
  return "set";
}

export const AGENT_ENVIRONMENT = "agent";

/**
 * An existing environment's wait timer and required reviewers, as the PUT body that keeps them:
 * the update endpoint may reset what a PUT leaves out (adversarial review on PR #483).
 */
export function keptProtections(env) {
  const body = {};
  for (const rule of env?.protection_rules ?? []) {
    if (rule.type === "wait_timer") body.wait_timer = rule.wait_timer;
    if (rule.type === "required_reviewers") {
      body.reviewers = (rule.reviewers ?? []).map((r) => ({ type: r.type, id: r.reviewer.id }));
      if (rule.prevent_self_review !== undefined)
        body.prevent_self_review = rule.prevent_self_review;
    }
  }
  if (env?.can_admins_bypass !== undefined) body.can_admins_bypass = env.can_admins_bypass;
  return body;
}

/**
 * The `agent` environment agent runs read their token from (runbook agent-environment.md,
 * AI-106): deployment branches `main` only, with its own CLAUDE_CODE_OAUTH_TOKEN secret. Creates
 * what's missing; leaves any other branch rule in place (and says so). Returns "ok", "set"
 * (something changed), "unsupported" (GitHub refused environments: a private repo on GitHub
 * Free; agent runs then read the repo secret) or "missing" (no token to set).
 */
export async function ensureAgentEnvironment(api, repo, io, token = tokenSource(io)) {
  const base = `repos/${repo}/environments/${AGENT_ENVIRONMENT}`;
  let changed = false;
  const env = api("GET", base);
  if (env.status !== 200 && env.status !== 404)
    throw new Error(`read ${repo} environment ${AGENT_ENVIRONMENT}: HTTP ${env.status}`);
  if (env.status === 404 || env.data?.deployment_branch_policy?.custom_branch_policies !== true) {
    const put = api("PUT", base, {
      ...(env.status === 200 ? keptProtections(env.data) : {}),
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    });
    if (put.status !== 200 && put.status !== 404 && put.status !== 422)
      throw new Error(`set ${repo} environment ${AGENT_ENVIRONMENT}: HTTP ${put.status}`);
    if (put.status !== 200) {
      io.log(
        `${repo}: GitHub refused environment ${AGENT_ENVIRONMENT} (HTTP ${put.status}; a private repo on GitHub Free has none). Agent runs read the repo secret.`,
      );
      return "unsupported";
    }
    changed = true;
  }
  const policies = api("GET", `${base}/deployment-branch-policies`);
  if (policies.status !== 200)
    throw new Error(`read ${repo} ${AGENT_ENVIRONMENT} branch rules: HTTP ${policies.status}`);
  const rules = policies.data?.branch_policies ?? [];
  if (!rules.some((p) => p.name === "main" && (p.type ?? "branch") === "branch")) {
    const add = api("POST", `${base}/deployment-branch-policies`, { name: "main", type: "branch" });
    if (add.status !== 200)
      throw new Error(`add branch rule main to ${AGENT_ENVIRONMENT}: HTTP ${add.status}`);
    changed = true;
  }
  const others = rules.filter((p) => p.name !== "main").map((p) => p.name);
  if (others.length)
    io.log(
      `${repo}: environment ${AGENT_ENVIRONMENT} also allows ${others.join(", ")}; take them off so only main can read its token`,
    );
  const secret = api("GET", `${base}/secrets/${TOKEN_SECRET}`);
  if (secret.status === 404) {
    const value = await token();
    if (!value) {
      io.log(noToken(repo, `environment ${AGENT_ENVIRONMENT} secret`));
      return "missing";
    }
    io.setSecret(repo, TOKEN_SECRET, value, AGENT_ENVIRONMENT);
    changed = true;
  } else if (secret.status !== 200) {
    throw new Error(`read ${AGENT_ENVIRONMENT} secret ${TOKEN_SECRET}: HTTP ${secret.status}`);
  }
  io.log(
    `${repo}: environment ${AGENT_ENVIRONMENT} (main only, ${TOKEN_SECRET}) ${changed ? "set" : "already set"}`,
  );
  return changed ? "set" : "ok";
}

/** The real terminal, clock, `claude`, `gh secret set` and Keychain, for the token and the PR waits. */
export function realIo() {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    env: process.env,
    platform: process.platform,
    interactive,
    log: (s) => console.log(s),
    now: () => Date.now(),
    sleep: (ms) => delay(ms),
    ask,
    askHidden,
    setupToken: () => {
      const r = spawnSync("claude", ["setup-token"], { stdio: "inherit" });
      return !r.error && r.status === 0;
    },
    setSecret: (repo, name, value, environment) => {
      const env = environment ? ["--env", environment] : [];
      const r = spawnSync("gh", ["secret", "set", name, "--repo", repo, ...env], {
        input: value,
        encoding: "utf8",
      });
      if (r.error || r.status !== 0)
        throw new Error(`gh secret set ${name} failed: ${r.stderr ?? r.error}`);
    },
    keychainRead: () => {
      const r = spawnSync(
        "security",
        ["find-generic-password", "-s", KEYCHAIN.service, "-a", KEYCHAIN.account, "-w"],
        { encoding: "utf8" },
      );
      return r.status === 0 ? r.stdout.trim() || null : null;
    },
    // Through `security -i` on stdin, so the token is never in a process's argv.
    keychainWrite: (token) => {
      if (!TOKEN_SHAPE.test(token)) throw new Error("refusing to store a token of unknown shape");
      const r = spawnSync("security", ["-i"], {
        input: `add-generic-password -U -s ${KEYCHAIN.service} -a ${KEYCHAIN.account} -w "${token}"\n`,
        encoding: "utf8",
      });
      console.log(r.status === 0 ? "Kept in your Keychain." : "Couldn't save it to your Keychain.");
    },
  };
}

function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    }),
  );
}

/** A prompt that echoes nothing the user types. */
function askHidden(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let muted = false;
  const write = rl._writeToOutput?.bind(rl);
  rl._writeToOutput = (s) => {
    if (!muted && write) write(s);
  };
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}
