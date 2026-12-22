#!/usr/bin/env node
// The preview check's browser runner (AI-878, ADR-0424): the one command the preview-check agent
// may run with Bash. It opens one page of the PR preview in headless Chromium (Playwright), prints
// what the page shows, and can save a screenshot in the run's artifacts folder.
//
// Usage: preview-browser.mjs <path> [--screenshot <name>.png] [--full-page]
//   <path> starts with `/` and stays on the preview's origin.
//
// Set by the workflow, never by the agent:
//   PREVIEW_ORIGIN         https://pr-<n>---<service>-preview-... (checked by executor-preview-check.mjs)
//   PREVIEW_ARTIFACTS_DIR  where screenshots go (uploaded as an artifact after the run)
//   PREVIEW_ID_TOKEN_FILE  optional: an ID token for the preview; sent only to the preview host
//   PREVIEW_PLAYWRIGHT     optional: the Playwright module to load (default `playwright`, resolved
//                          from where the workflow copied this file and installed Playwright)
//
// Every request to another host is aborted here, and the sandbox's network allowlist (the profile's
// preview-check entry) refuses it again. The page is read-only: the runner never clicks or submits.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** Characters of page text printed per call (the agent's context is the cap's reason). */
export const MAX_TEXT = 4000;
/** One navigation's limit, in milliseconds. */
export const NAV_TIMEOUT_MS = 30_000;
const SHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.png$/;

/** The page to open: `path` on `origin`, or throws when it would leave the origin. */
export function pageUrl(path, origin) {
  const base = new URL(origin);
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new Error("the path must start with a single /");
  }
  const url = new URL(path, base);
  if (url.origin !== base.origin) throw new Error("the path leaves the preview");
  return url.href;
}

/** Whether the browser may send a request: only to the preview's own host, over https. */
export function allowRequest(url, host) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === host && u.port === "";
  } catch {
    return false;
  }
}

/** A screenshot file name: one PNG name, no folder, no `..`. */
export function screenshotName(name) {
  if (typeof name !== "string" || !SHOT_NAME.test(name) || name.includes("..")) {
    throw new Error("--screenshot must be a file name ending in .png");
  }
  return name;
}

/** The page text, whitespace folded and capped at MAX_TEXT. */
export function textExcerpt(text) {
  const folded = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return folded.length > MAX_TEXT ? `${folded.slice(0, MAX_TEXT)} [cut]` : folded;
}

const loadPlaywright = (env) => import(env.PREVIEW_PLAYWRIGHT || "playwright");

/**
 * Opens `path` on the preview and returns what it shows, one `key: value` line each. `load` gives
 * the Playwright module (tests pass a fake browser); `env` holds the workflow's variables.
 */
export async function run(path, values, { env = process.env, load = loadPlaywright } = {}) {
  const origin = env.PREVIEW_ORIGIN ?? "";
  const host = new URL(origin).hostname;
  const target = pageUrl(path, origin);
  const shot = values.screenshot ? screenshotName(values.screenshot) : "";
  const dir = env.PREVIEW_ARTIFACTS_DIR ?? "";
  if (shot && !dir) throw new Error("PREVIEW_ARTIFACTS_DIR is not set");
  const tokenFile = env.PREVIEW_ID_TOKEN_FILE;
  const token = tokenFile ? readFileSync(tokenFile, "utf8").trim() : "";
  const { chromium } = await load(env);
  const proxy = env.HTTPS_PROXY || env.https_proxy;
  const browser = await chromium.launch({
    headless: true,
    ...(proxy ? { proxy: { server: proxy } } : {}),
  });
  const blocked = new Set();
  try {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (!allowRequest(url, host)) {
        blocked.add(URL.canParse(url) ? new URL(url).host : "unparsed");
        return route.abort("blockedbyclient");
      }
      const headers = { ...route.request().headers() };
      if (token) headers.authorization = `Bearer ${token}`;
      return route.continue({ headers });
    });
    const page = await context.newPage();
    const response = await page.goto(target, { waitUntil: "load", timeout: NAV_TIMEOUT_MS });
    const body = await page
      .locator("body")
      .innerText({ timeout: 5000 })
      .catch(() => "");
    const lines = [
      `url: ${page.url()}`,
      `status: ${response ? response.status() : "none"}`,
      `title: ${textExcerpt(await page.title()).slice(0, 300)}`,
      `text: ${textExcerpt(body)}`,
    ];
    if (shot) {
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, shot), fullPage: Boolean(values["full-page"]) });
      lines.push(`screenshot: ${shot}`);
    }
    if (blocked.size > 0) lines.push(`blocked hosts: ${[...blocked].sort().join(", ")}`);
    return lines;
  } finally {
    await browser.close();
  }
}

/** The CLI on `args`: prints the page or the error; returns the exit code. */
export async function cli(args, { out = process.stdout, err = process.stderr, ...deps } = {}) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { screenshot: { type: "string" }, "full-page": { type: "boolean" } },
    });
    if (positionals.length !== 1) throw new Error("give one path, e.g. /");
    out.write(`${(await run(positionals[0], values, deps)).join("\n")}\n`);
    return 0;
  } catch (error) {
    err.write(`preview-browser: ${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await cli(process.argv.slice(2));
}
