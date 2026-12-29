// AI-1282: this repo's Claude token setup in one command, for Andy's Mac. The control plane's
// token sync does this for managed repos but skips this one (the App never writes its own
// settings), so here it was runbook steps by hand: agent-environment.md steps 1–3, 5 and 6 and
// github-app.md §14 step 6. Safe to run again: it does only what is missing.
//
//   pnpm claude-token [owner/repo] [--rotate]
//
// --rotate writes a new token everywhere it lives (each environment and, while it remains, the
// repo secret) from `claude setup-token`. Otherwise the token comes from $CLAUDE_CODE_OAUTH_TOKEN,
// else your macOS Keychain, else `claude setup-token` and a hidden prompt. It goes only to
// `gh secret set`.
/* global console */
import { Buffer } from "node:buffer";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { jobsReadingTheTokenBare } from "../platform/actions/review-owner-check/bare-jobs.mjs";
import { ghApi } from "../platform/baseline/baseline.mjs";
import {
  TOKEN_SECRET,
  ensureAgentEnvironment,
  realIo,
  tokenSource,
} from "../platform/baseline/onboard.mjs";

export const DEFAULT_REPO = "albernhagen/andy-intelligence";
export const APP_SLUG = "andy-intelligence-control";
/** Environments the App must rule before the repo secret may go (ADR-0611). */
export const RULED = ["agent", "review"];
/**
 * Gets the token and the App rule only where it exists (preview-check.md); never created here.
 * AI-1311: not in RULED, so its rule never holds back the repo secret's removal.
 */
const OPTIONAL = ["preview-check"];
const WORKFLOWS = ".github/workflows";

const USAGE = `Usage: pnpm claude-token [owner/repo] [--rotate]
Sets up the Claude token for ${DEFAULT_REPO} (default): environments agent and review, the App
protection rule on both and on preview-check where it exists, then deletes the repo-level
secret once its checks pass.
  --rotate   write a new token everywhere it lives`;

export function parseArgs(argv) {
  const o = { repo: DEFAULT_REPO, rotate: false, help: false };
  for (const a of argv) {
    if (a === "--rotate") o.rotate = true;
    else if (a === "-h" || a === "--help") o.help = true;
    else if (/^[\w.-]+\/[\w.-]+$/.test(a)) o.repo = a;
    else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  return o;
}

/** "present" or "absent"; throws on any other answer. */
function presence(res, what) {
  if (res.status === 200) return "present";
  if (res.status === 404) return "absent";
  throw new Error(`read ${what}: HTTP ${res.status}`);
}

const envBase = (repo, env) => `repos/${repo}/environments/${env}`;

/** The `review` environment, created with no branch restriction (reviews run on PR branches). */
export function ensureReviewEnvironment(api, repo, io) {
  const base = envBase(repo, "review");
  if (presence(api("GET", base), `${repo} environment review`) === "present") return "ok";
  const put = api("PUT", base, {});
  if (put.status !== 200) throw new Error(`create ${repo} environment review: HTTP ${put.status}`);
  io.log(`${repo}: created environment review`);
  return "set";
}

/** Writes the token to `env` when it has none ("set"), or always on --rotate ("replaced"). */
export async function ensureEnvToken({ api, repo, io, token }, env, rotate) {
  const had = presence(
    api("GET", `${envBase(repo, env)}/secrets/${TOKEN_SECRET}`),
    `${env} secret ${TOKEN_SECRET}`,
  );
  if (had === "present" && !rotate) return "ok";
  const value = await token();
  if (!value) throw new Error(`no Claude token to write to ${env}; set $${TOKEN_SECRET}`);
  io.setSecret(repo, TOKEN_SECRET, value, env);
  const done = had === "present" ? "replaced" : "set";
  io.log(`${repo}: ${done} ${env} secret ${TOKEN_SECRET}`);
  return done;
}

/** Enables the App's protection rule on `env` (github-app.md §14 step 6). */
export function ensureAppRule(api, repo, env, io, slug = APP_SLUG) {
  const base = `${envBase(repo, env)}/deployment_protection_rules`;
  const rules = api("GET", base);
  if (rules.status !== 200) throw new Error(`read ${env} protection rules: HTTP ${rules.status}`);
  const listed = rules.data?.custom_deployment_protection_rules ?? [];
  if (listed.some((r) => r.app?.slug === slug)) return "ok";
  const apps = api("GET", `${base}/apps`);
  if (apps.status !== 200) throw new Error(`read ${env} rule apps: HTTP ${apps.status}`);
  const app = (apps.data?.available_custom_deployment_protection_rule_integrations ?? []).find(
    (a) => a.slug === slug,
  );
  if (!app)
    throw new Error(
      `${slug} isn't offered as a protection rule on ${env}: grant it Deployments write and the event first (github-app.md §14 steps 1–5)`,
    );
  const add = api("POST", base, { integration_id: app.id });
  if (add.status !== 200 && add.status !== 201)
    throw new Error(`enable ${slug} on ${env}: HTTP ${add.status}`);
  io.log(`${repo}: ${env} now waits for the ${slug} secrets check`);
  return "set";
}

/** Jobs on the default branch that read the token with no environment, `file: job`. */
export function bareJobs(api, repo) {
  const info = api("GET", `repos/${repo}`);
  if (info.status !== 200) throw new Error(`read ${repo}: HTTP ${info.status}`);
  const ref = encodeURIComponent(info.data.default_branch);
  const list = api("GET", `repos/${repo}/contents/${WORKFLOWS}?ref=${ref}`);
  if (list.status === 404) return [];
  if (list.status !== 200) throw new Error(`list ${WORKFLOWS}: HTTP ${list.status}`);
  return list.data
    .filter((f) => f.type === "file" && /\.ya?ml$/.test(f.name))
    .flatMap((f) => {
      const file = api("GET", `repos/${repo}/contents/${WORKFLOWS}/${f.name}?ref=${ref}`);
      if (file.status !== 200) throw new Error(`read ${f.name}: HTTP ${file.status}`);
      const text = Buffer.from(file.data.content ?? "", "base64").toString("utf8");
      return jobsReadingTheTokenBare(text).map((job) => `${f.name}: ${job}`);
    });
}

/**
 * Whether the repo secret may go now: the sync's guards (ADR-0611), plus nothing in `agent` or
 * `review` changed in this run, so a refine and a PR review get to prove the new setup first.
 */
export function repoSecretVerdict({ repoSecret, changed, bare }) {
  if (repoSecret !== "present") return { remove: false, reason: "already gone" };
  // A real block first, so a first run that also changed something still names it.
  if (bare.length)
    return { remove: false, reason: `these jobs read it with no environment: ${bare.join("; ")}` };
  // Expected on a first run or a rotation, not a failure: the setup needs proving first.
  if (changed.length)
    return { remove: false, wait: true, reason: `just changed ${changed.join(", ")}` };
  return { remove: true };
}

/** Steps 1–3 and 5, the optional environments and the App rules; returns what was set up, or null. */
async function setUpEnvironments(ctx, rotate) {
  const { api, repo, io, token } = ctx;
  const changed = [];
  const agent = await ensureAgentEnvironment(api, repo, io, token);
  if (agent === "unsupported" || agent === "missing") return null;
  if (agent === "set") changed.push("agent");
  // A token replaced on --rotate isn't a setup change; a first one written is.
  if (rotate && (await ensureEnvToken(ctx, "agent", true)) === "set") changed.push("agent");
  if (ensureReviewEnvironment(api, repo, io) === "set") changed.push("review");
  if ((await ensureEnvToken(ctx, "review", rotate)) === "set") changed.push("review");
  for (const env of OPTIONAL) {
    if (presence(api("GET", envBase(repo, env)), `environment ${env}`) === "absent") continue;
    await ensureEnvToken(ctx, env, rotate);
    ensureAppRule(api, repo, env, io);
  }
  for (const env of RULED) if (ensureAppRule(api, repo, env, io) === "set") changed.push(env);
  return [...new Set(changed)];
}

/** Step 6: deletes the repo secret when the verdict allows, else keeps (and on --rotate replaces) it. */
async function settleRepoSecret(ctx, changed, rotate) {
  const { api, repo, io, token } = ctx;
  const secretPath = `repos/${repo}/actions/secrets/${TOKEN_SECRET}`;
  const repoSecret = presence(api("GET", secretPath), `repo secret ${TOKEN_SECRET}`);
  const bare = repoSecret === "present" ? bareJobs(api, repo) : [];
  const verdict = repoSecretVerdict({ repoSecret, changed, bare });
  if (verdict.remove) {
    const del = api("DELETE", secretPath);
    if (del.status !== 204 && del.status !== 404)
      throw new Error(`delete repo secret ${TOKEN_SECRET}: HTTP ${del.status}`);
    io.log(`${repo}: deleted the repo secret ${TOKEN_SECRET}; only agent and review hold it now`);
    return 0;
  }
  if (repoSecret !== "present") {
    io.log(`${repo}: Claude token set up; no repo secret`);
    return 0;
  }
  if (rotate) {
    io.setSecret(repo, TOKEN_SECRET, await token());
    io.log(`${repo}: replaced the repo secret ${TOKEN_SECRET}`);
  }
  if (verdict.wait) {
    io.log(
      `Done: the Claude token is set up (${verdict.reason}). Next: once a refine and a PR review pass, run \`pnpm claude-token\` again to delete the repo secret.`,
    );
    return 0;
  }
  io.log(`${repo}: kept the repo secret ${TOKEN_SECRET}: ${verdict.reason}`);
  return 1;
}

/** Runs every step; returns the exit code (0 done or waiting for a second run, 1 blocked). */
export async function setup({ api, io, repo, rotate }) {
  // Checked before any write, so a rotation never leaves environments holding different tokens.
  if (rotate && !io.interactive)
    throw new Error("--rotate runs `claude setup-token`, so it needs a terminal; nothing changed");
  // --rotate wants a new token: $CLAUDE_CODE_OAUTH_TOKEN and the Keychain may hold the old one,
  // so it always runs `claude setup-token`.
  const token = tokenSource(rotate ? { ...io, env: {}, keychainRead: () => null } : io);
  const ctx = { api, repo, io, token };
  const changed = await setUpEnvironments(ctx, rotate);
  if (changed === null) return 1;
  // A new token is unproven until a refine and a PR review pass, so the repo secret stays.
  return settleRepoSecret(ctx, rotate ? [...changed, "the token"] : changed, rotate);
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  return setup({ api: ghApi, io: realIo(), repo: o.repo, rotate: o.rotate });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e.message);
      process.exitCode = 2;
    },
  );
}
