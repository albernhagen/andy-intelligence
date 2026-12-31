#!/usr/bin/env node
// A browser for the build sandbox (AI-1469, ADR-0738), as executor-go.mjs does for Go modules. The
// sandbox can't download one, so when the repo's lockfile has @playwright/test the agent job
// installs the matching Chromium here, before the agent and outside the sandbox, into a folder
// handed to root, so the agent's commands can read it and not change it.
//
// The installer is the platform's own copy of `playwright` from the public npm registry, at the
// exact version the lockfile names, with install scripts off: nothing from the repo runs, and the
// installer gets a fixed environment with no credential.
//
// The sandbox also hides /etc, where the font settings live, so they are copied next to the
// browser; the agent's step points FONTCONFIG_FILE at the copy.
//
// Usage: executor-browser.mjs
//   env WORKSPACE (the checkout), RUNNER_TEMP (holds the installer; the sandbox can't read it),
//   GITHUB_OUTPUT. Writes `found` (true only once every version is
//   installed). A failure only warns: the agent runs without a browser and CI still runs the
//   browser tests.
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The platform's folder for the browser. The workflow and the test bed name the paths in it. */
export const BROWSER_ROOT = "/tmp/agent-browser";
/** At most this many Playwright versions of one lockfile get their browser. */
export const MAX_VERSIONS = 2;
const NPM_TIMEOUT_MS = 2 * 60_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const ENTRY =
  /^\s+'?\/?@playwright\/test@([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-[0-9A-Za-z.-]{1,60})?)(?=[:('])/gm;

/** The exact @playwright/test versions a pnpm lockfile resolves, each once. */
export function playwrightVersions(lockfile) {
  return [...new Set([...lockfile.matchAll(ENTRY)].map((m) => m[1]))].sort();
}

/** The installer's whole environment: no credential, no repo or user npm settings. */
export function installEnv(env, root = BROWSER_ROOT) {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    PLAYWRIGHT_BROWSERS_PATH: join(root, "browsers"),
    npm_config_userconfig: "/dev/null",
    npm_config_registry: "https://registry.npmjs.org/",
  };
}

/** Installs one version's Chromium and the system libraries and fonts it needs. */
function installVersion(version, { env, root, exec }) {
  const dir = join(env.RUNNER_TEMP, `playwright-${version}`);
  const options = { cwd: env.RUNNER_TEMP, env: installEnv(env, root), stdio: "inherit" };
  exec(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--prefix",
      dir,
      `playwright@${version}`,
    ],
    { ...options, timeout: NPM_TIMEOUT_MS },
  );
  exec(
    "node",
    [join(dir, "node_modules/playwright/cli.js"), "install", "--with-deps", "chromium"],
    {
      ...options,
      timeout: INSTALL_TIMEOUT_MS,
    },
  );
}

/** Installs the browser when the repo uses Playwright; returns whether the agent has one. */
export function installBrowser({
  env,
  root = BROWSER_ROOT,
  fonts = "/etc/fonts",
  exec = execFileSync,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  let lockfile = "";
  try {
    lockfile = readFileSync(join(env.WORKSPACE, "pnpm-lock.yaml"), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const versions = playwrightVersions(lockfile);
  if (versions.length === 0) {
    log("No @playwright/test in the lockfile: no browser.");
    return false;
  }
  try {
    if (versions.length > MAX_VERSIONS) {
      throw new Error(`${versions.length} Playwright versions; at most ${MAX_VERSIONS}`);
    }
    // Not recursive: a folder someone else made first fails here, so none can be planted.
    mkdirSync(root);
    for (const version of versions) installVersion(version, { env, root, exec });
    // Most of /etc/fonts/conf.d is symlinks out of the folder: copy what they point at.
    cpSync(fonts, join(root, "fonts"), { recursive: true, dereference: true });
    // Root's, so the agent's commands, which run as the runner user, can't change it.
    exec("sudo", ["chown", "-R", "root:root", root], { stdio: "inherit" });
    exec("sudo", ["chmod", "-R", "a+rX,go-w", root], { stdio: "inherit" });
  } catch (err) {
    const reason = String(err.message).split("\n")[0].slice(0, 200);
    log(
      `::warning title=claude-executor::Couldn't install Playwright's Chromium (${reason}); the agent runs without a browser.`,
    );
    return false;
  }
  log(`Chromium for Playwright ${versions.join(", ")} is in ${root}.`);
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = installBrowser({ env: process.env });
  appendFileSync(process.env.GITHUB_OUTPUT, `found=${found}\n`);
}
