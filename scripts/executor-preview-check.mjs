#!/usr/bin/env node
// Preview check task (AI-878, ADR-0424): the executor's checks around one `preview-check` run, an
// agent that opens a PR's preview in a headless browser (procedure platform/procedures/preview-check.md).
//
// Usage: executor-preview-check.mjs --target --url <url> --service <name> [--pr <n>] [--service-url <url>]
//   Prints the preview host, or fails: the URL must be the project's `<service>-preview` Cloud
//   Run service on a `pr-<n>` tag (and that PR, when --pr is given). With --service-url (the repo's
//   own preview service URL, AI-1144) the host must be exactly `pr-<n>---` plus that URL's host, so
//   a service of the same name in another GCP project is refused. The executor's preview job runs
//   it before it mints a token, so a task naming any other URL never opens it.
//
// Usage: executor-preview-check.mjs --collect --dir <artifactsDir> --out <uploadDir> --verdict <file>
//   Copies the run's screenshots (PNG files only, no symlinks, capped) into the upload folder the
//   workflow uploads as an artifact, and checks the verdict before it goes to the control plane:
//   every screenshot it names was collected, and it carries no token. Prints what it dropped.
//   With --pr <n> --sha <head> (AI-1139) it also writes `check.json` beside them: the PR, the
//   checked head and each collected screenshot's caption, for scripts/preview-shots-report.mjs.
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Buffer } from "node:buffer";
import { URL, fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HOST, INTERNAL_SUFFIX } from "./executor-profile.mjs";

/** A Cloud Run service name: lowercase letters, digits and inner hyphens, at most 49 characters. */
export const SERVICE_NAME = /^[a-z]([a-z0-9-]{0,47}[a-z0-9])?$/;

/** The host of an https URL with no user, port, query or fragment and a public name; or throws. */
function plainHttpsHost(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ""));
  } catch {
    throw new Error("the preview URL does not parse");
  }
  if (parsed.protocol !== "https:") throw new Error("the preview URL must be https");
  const extras = [parsed.username, parsed.password, parsed.port, parsed.search, parsed.hash];
  if (extras.some((part) => part !== "")) {
    throw new Error("the preview URL must have no user, port, query or fragment");
  }
  const host = parsed.hostname;
  if (host.length > 253 || !HOST.test(host) || INTERNAL_SUFFIX.test(host)) {
    throw new Error("the preview URL's host is not a public host name");
  }
  return host;
}

/**
 * The preview a task may open, from its URL: `https://pr-<n>---<service>-preview-<suffix>` on
 * `run.app` (both Cloud Run URL forms: `-<hash>-<region>.a.run.app` and
 * `-<project number>.<region>.run.app`). No user info, port, query or fragment; any path. Returns
 * `{ host, pr, origin }`; throws for anything else, so the browser's allowlist is only that host.
 */
export function previewTarget(url, { service, pr, serviceUrl } = {}) {
  if (!SERVICE_NAME.test(service ?? "")) {
    throw new Error("--service must be a Cloud Run service name");
  }
  const host = plainHttpsHost(url);
  const re = new RegExp(
    `^pr-([1-9][0-9]{0,9})---${service}-preview-[a-z0-9-]+\\.(?:a|[a-z0-9-]+)\\.run\\.app$`,
  );
  const match = re.exec(host);
  if (!match) {
    throw new Error(`the URL is not a pr-<n> tag of ${service}-preview on run.app`);
  }
  const tagged = Number(match[1]);
  if (pr !== undefined && pr !== "" && String(tagged) !== String(pr).trim()) {
    throw new Error(`the URL is the preview of PR ${tagged}, not PR ${pr}`);
  }
  if (serviceUrl !== undefined && serviceUrl !== "") {
    const own = plainHttpsHost(serviceUrl);
    if (host !== `pr-${tagged}---${own}`) {
      throw new Error("the URL is not a pr-<n> tag of the repo's own preview service");
    }
  }
  return { host, pr: tagged, origin: `https://${host}` };
}

/** Screenshots one run may upload (the verdict's own cap, PREVIEW_CHECK_LIMITS.screenshots). */
export const MAX_SCREENSHOTS = 20;
/** Bytes one screenshot may have (ADR-0028: the artifact is capped, not the agent's word). */
export const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
/** Entries the collect walk reads before it stops (a run that wrote thousands gets none past it). */
export const MAX_ENTRIES = 500;
/** The verdict's screenshot path shape (preview-check.schema.json). */
const SHOT_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(path) {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(PNG_MAGIC.length);
    return readSync(fd, head, 0, head.length, 0) === head.length && head.equals(PNG_MAGIC);
  } finally {
    closeSync(fd);
  }
}

/**
 * The screenshots in `dir` worth uploading: regular PNG files (by their bytes, not their name)
 * under MAX_SCREENSHOT_BYTES, at most MAX_SCREENSHOTS, in path order, never through a symlink.
 * Returns `{ keep, drop }`, repo-style relative paths; drop says why.
 */
export function screenshotFiles(dir) {
  const keep = [];
  const drop = [];
  const queue = [""];
  let seen = 0;
  while (queue.length > 0) {
    const rel = queue.shift();
    const names = readdirSync(join(dir, rel)).sort();
    for (const name of names) {
      const path = rel === "" ? name : `${rel}/${name}`;
      if (++seen > MAX_ENTRIES) {
        drop.push({ path, why: "too many files" });
        return { keep, drop };
      }
      const stat = lstatSync(join(dir, path));
      if (stat.isDirectory()) {
        queue.push(path);
      } else if (!stat.isFile()) {
        drop.push({ path, why: "not a regular file" });
      } else if (!SHOT_PATH.test(path)) {
        drop.push({ path, why: "bad name" });
      } else if (stat.size > MAX_SCREENSHOT_BYTES) {
        drop.push({ path, why: "too large" });
      } else if (!isPng(join(dir, path))) {
        drop.push({ path, why: "not a PNG" });
      } else if (keep.length >= MAX_SCREENSHOTS) {
        drop.push({ path, why: "over the cap" });
      } else {
        keep.push(path);
      }
    }
  }
  return { keep, drop };
}

/** A JSON web token's shape (an ID token is one): three base64url parts, the first `eyJ`. */
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

/**
 * Problems with the verdict text before it leaves the runner: a token in it (the ID token, or
 * anything shaped like one), or a screenshot path that was not collected. The control plane
 * still validates the verdict itself (`previewCheckVerdictFor`); this only stops a leak.
 */
export function verdictProblems(text, { collected, token = "" }) {
  const problems = [];
  if ((token !== "" && text.includes(token)) || JWT.test(text)) {
    problems.push("the verdict carries a token");
  }
  let verdict;
  try {
    verdict = JSON.parse(text);
  } catch {
    return [...problems, "the verdict is not JSON"];
  }
  const have = new Set(collected);
  for (const path of screenshotPaths(verdict)) {
    if (!have.has(path)) problems.push(`screenshot ${String(path)} was not collected`);
  }
  return problems;
}

const list = (value) => (Array.isArray(value) ? value : []);

/** Every screenshot path a verdict names, whatever its shape (the schema is checked later). */
function screenshotPaths(verdict) {
  return list(verdict?.tickets).flatMap((ticket) =>
    list(ticket?.criteria).flatMap((c) => list(c?.screenshots).map((shot) => shot?.path)),
  );
}

/**
 * The ID token to look for in the verdict. PREVIEW_ID_TOKEN_FILE set but unreadable fails the run
 * (collect runs before the token is deleted), so the exact-token check is never skipped silently.
 */
function readToken(tokenFile) {
  if (!tokenFile) return "";
  try {
    return readFileSync(tokenFile, "utf8").trim();
  } catch {
    throw new Error("PREVIEW_ID_TOKEN_FILE is set but unreadable; collect before deleting it");
  }
}

function collectMain(values, env) {
  if (!values.dir || !values.out || !values.verdict) {
    throw new Error("--collect needs --dir, --out and --verdict");
  }
  const token = readToken(env.PREVIEW_ID_TOKEN_FILE);
  const { keep, drop } = screenshotFiles(values.dir);
  for (const path of keep) {
    mkdirSync(dirname(join(values.out, path)), { recursive: true });
    copyFileSync(join(values.dir, path), join(values.out, path));
  }
  const lines = drop.map(({ path, why }) => `dropped ${path}: ${why}`);
  const text = readFileSync(values.verdict, "utf8");
  const problems = verdictProblems(text, { collected: keep, token });
  if (problems.length > 0) throw new Error(problems.join("; "));
  if (values.pr !== undefined || values.sha !== undefined) {
    const check = checkFile(JSON.parse(text), { pr: values.pr, sha: values.sha, collected: keep });
    writeFileSync(join(values.out, CHECK_FILE), `${JSON.stringify(check)}\n`);
  }
  return [...lines, `collected ${keep.length} screenshot(s)`];
}

/** The file beside the screenshots that names their PR, head and captions (AI-1139). */
export const CHECK_FILE = "check.json";
/** Longest caption, ticket key or criterion `check.json` keeps. */
const MAX_TEXT = 300;
const capped = (value) => String(value ?? "").slice(0, MAX_TEXT);

/**
 * `check.json` for the report job: the PR, the checked head and, per collected screenshot, its
 * caption, ticket and criterion (model-written: the report escapes them). Throws on a bad PR or head.
 */
export function checkFile(verdict, { pr, sha, collected }) {
  if (!/^[1-9][0-9]{0,8}$/.test(String(pr ?? ""))) throw new Error("--pr must be a PR number");
  if (!/^[0-9a-f]{40}$/.test(String(sha ?? ""))) throw new Error("--sha must be a 40-hex commit");
  const have = new Set(collected);
  const shots = [];
  for (const ticket of list(verdict?.tickets)) {
    for (const c of list(ticket?.criteria)) {
      for (const shot of list(c?.screenshots)) {
        if (!have.has(shot?.path) || shots.some((s) => s.path === shot.path)) continue;
        shots.push({
          path: shot.path,
          caption: capped(shot.caption),
          ticket: capped(ticket.key),
          criterion: capped(c.criterion),
        });
      }
    }
  }
  return { pr: Number(pr), headSha: sha, shots };
}

/** Runs the CLI on `args`; returns the lines to print, or throws. */
export function main(args, env = process.env) {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: "boolean" },
      collect: { type: "boolean" },
      url: { type: "string" },
      service: { type: "string" },
      pr: { type: "string" },
      sha: { type: "string" },
      "service-url": { type: "string" },
      dir: { type: "string" },
      out: { type: "string" },
      verdict: { type: "string" },
    },
  });
  if (values.collect) return collectMain(values, env);
  if (!values.target) throw new Error("--target or --collect is required");
  const { host } = previewTarget(values.url, {
    service: values.service,
    pr: values.pr,
    serviceUrl: values["service-url"],
  });
  return [host];
}

/** main() with its output written and its error turned into an exit code. */
export function cli(args, { env = process.env, out = process.stdout, err = process.stderr } = {}) {
  try {
    out.write(`${main(args, env).join("\n")}\n`);
    return 0;
  } catch (error) {
    err.write(`executor-preview-check: ${error.message}\n`);
    return 1;
  }
}

const isCli = process.argv[1] === fileURLToPath(import.meta.url);
if (isCli) process.exitCode = cli(process.argv.slice(2));
