#!/usr/bin/env node
// Executor permission profile (ADR-0040, ARCHITECTURE §7.2): builds the Claude Code managed
// settings for one headless run from platform/executor/profile.json, the run's step and the
// project's CODEOWNERS. Every CODEOWNERS path becomes an `Edit` deny, so the agent can't change
// owned files, except for the build and improve steps (AI-873, ADR-0413, AI-1189: KEPT_PATH_STEPS), whose kept-path
// changes go on a PR only Andy merges; the profile's own denies hold for every step. The workflow
// installs the result as /etc/claude-code/managed-settings.json.
//
// Usage: executor-profile.mjs --step <step> --out <file> [--codeowners <file>] [--root <dir>]
//        [--profile <profile.json>] [--verify-host <host>] [--pr-files <file>]
// --pr-files (the fix step, AI-1471): the files its PR changes, NUL-separated. An owner-merge rule
// that matches one of them is left out, so the agent can repair that file; publish then refuses
// every other file under the rule (fixRefusals).
// --verify-host fills `${VERIFY_HOST}` in a step's rules (the verify step, AI-188); a step that
// names it is refused without a valid host. --preview-host fills `${PREVIEW_HOST}` the same way for
// the preview-check step (AI-878), which is also refused without its own profile entry or with one
// that lets the agent edit, search the web or reach another host (previewCheckProblems).
// --root is the project checkout (default: cwd); CODEOWNERS paths are anchored there.
//
// Usage: executor-profile.mjs --make-dirs --settings <managed-settings.json> [--root <dir>]
//   [--stand-ins <file>]
// Makes each CODEOWNERS-owned (anchored Edit-denied) directory the checkout lacks, empty (AI-661). For an absent deny path
// Claude Code's sandbox mounts an unreadable placeholder, which lint tools that walk the checkout
// (prettier, ESLint) fail on; a real empty directory is bound read-only instead. AI-1405: each
// absent denied file (a CODEOWNERS `/CLAUDE.md` the repo lacks) is made empty the same way and
// listed in .git/info/exclude, so git never shows or collects it. Prints each directory and file
// it made; --stand-ins also writes the files, NUL-separated, for the pre-agent manifest (AI-1417).
//
// AI-677: Claude Code's Linux sandbox binds anchored paths only, so the profile's any-depth rules
// (`Read(//**/x)`, `Edit(//**/x/**)`) hold the Read and Edit tools but not sandboxed Bash. For a
// step with a sandbox, each such rule is also anchored at every match in the checkout (scanned
// before the agent), and an Edit rule with no glob at the checkout root even when absent.
//
// AI-1307: the integrate step runs its e2e command in build's own sandbox (`sandboxFrom`), and is
// refused without its own entry or with one that lets the agent edit, search the web or leave the
// sandbox (integrateProblems).
//
// AI-964 (ADR-0405): the same scan adds the public registries the checkout's stack needs (Go,
// PyPI, container images) to the sandbox's network allowlist; see STACK_REGISTRIES.
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { matchesPrFile, readPaths } from "./executor-globs.mjs";

export const DEFAULT_PROFILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "platform",
  "executor",
  "profile.json",
);

/** CODEOWNERS patterns (gitignore-style) of lines that name at least one owner. */
export function codeownersPatterns(text) {
  const patterns = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    // Pattern = first run of non-whitespace, where `\ ` and `\#` are escapes.
    const match = line.match(/^((?:\\.|[^\s\\])+)(.*)$/);
    if (!match) continue;
    const owners = match[2].replace(/\s#.*$/, "").trim();
    // A pattern with no owners un-owns files; skipping it keeps the earlier, wider deny.
    if (owners === "") continue;
    patterns.push(match[1].replace(/\\(.)/g, "$1"));
  }
  return patterns;
}

/**
 * Converts one CODEOWNERS pattern to permission-rule paths anchored at `root` (absolute, as
 * `//abs/...`). Leading `/` or a slash in the middle = relative to the repo root; no slash = any
 * depth; trailing `/` = directory contents. A pattern that may name a directory also covers
 * everything under it.
 */
export function toRulePaths(pattern, root) {
  const anchor = `/${resolve(root)}`.replace(/\/+$/, "");
  let p = pattern;
  const isDir = p.endsWith("/");
  p = p.replace(/\/+$/, "");
  if (p === "" || p === "*" || p === "/*" || p === "**" || p === "/**") return [`${anchor}/**`];
  const anchored = p.startsWith("/") || p.includes("/");
  p = p.replace(/^\/+/, "");
  const body = anchored ? `${anchor}/${p}` : `${anchor}/**/${p}`;
  if (isDir) return [`${body}/**`];
  if (p.endsWith("/**") || p.endsWith("/*")) return [body];
  return [body, `${body}/**`];
}

/** Catch-all CODEOWNERS patterns: they request Andy's review on every PR, they protect nothing. */
export const CATCH_ALL = new Set(["*", "/*", "**", "/**"]);

/** Replaces `${ROOT}` in every string of a JSON value with the checkout's absolute path. */
function withRoot(value, root) {
  return JSON.parse(JSON.stringify(value).replaceAll("${ROOT}", resolve(root)));
}

/**
 * Merges the base settings, the step's allow/deny rules, the step's sandbox and CODEOWNERS Edit
 * denies (every owned pattern but the catch-all, ARCHITECTURE §4.5).
 */
/**
 * Steps that run under another step's rules. A sync run (AI-72, ADR-0083) merges main and runs the
 * project's checks: exactly the build's tools and sandbox, so it can't drift from them. A fix run
 * (AI-443, ADR-0178) edits an open PR's branch and runs the checks: the same. An Improve run
 * (AI-1189, ADR-0535) edits the checkout for up to 3 fixes, each published as its own PR: the same.
 */
export const STEP_ALIASES = { sync: "build", fix: "build", improve: "build" };

/**
 * Steps whose agent may edit kept paths (CODEOWNERS, ADR-0124) that the profile itself doesn't
 * deny (AI-873, ADR-0413): a build publishes them on a PR only Andy merges; so does an Improve
 * run, each fix on its own PR (AI-1189, ADR-0535). Every other step keeps an Edit deny per
 * CODEOWNERS pattern, as its publish refuses them; a fix only per pattern that matches no file its
 * PR changes (AI-1471, ADR-0731).
 */
export const KEPT_PATH_STEPS = new Set(["build", "improve"]);

/**
 * GitHub's files (workflows: AI-1281, the rest: AI-1471), the shared actions (AI-1471) and
 * infrastructure (AI-1452): only a build may change them, on a PR only Andy merges. Every other
 * write step gets an Edit deny on each, and its publish refuses them, whatever the profile or the
 * repo's CODEOWNERS says. A fix may repair one its PR already changes (ADR-0731).
 */
export const BUILD_ONLY_GLOBS = ["**/.github/**", "**/platform/actions/**", "**/infra/**"];

/** Build-only paths a fix may not edit even when its PR changes them: Terraform (ADR-0718). */
export const FIX_DENIED_GLOBS = ["**/infra/**"];

/**
 * A lowercase DNS host name: labels of letters, digits and inner hyphens, at least one dot, and a
 * last label that starts with a letter, so no IP address (a metadata endpoint) gets through.
 */
export const HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Private-network suffixes (RFC 6762, 8375 and common internal names): never a deployment's host. */
export const INTERNAL_SUFFIX =
  /\.(internal|local|localhost|localdomain|lan|home\.arpa|intranet|corp)$/;

/** Fills `${VERIFY_HOST}` in the step's rules; refuses a step that needs it without a valid host. */
function withVerifyHost(stepRules, verifyHost) {
  const text = JSON.stringify(stepRules);
  if (!text.includes("${VERIFY_HOST}")) return stepRules;
  if (
    !verifyHost ||
    verifyHost.length > 253 ||
    !HOST.test(verifyHost) ||
    INTERNAL_SUFFIX.test(verifyHost)
  ) {
    throw new Error("this step needs --verify-host <host>");
  }
  return JSON.parse(text.replaceAll("${VERIFY_HOST}", verifyHost));
}

/**
 * AI-878 (ADR-0424): the preview check, an agent with a headless browser on one PR preview. Its
 * rules must come from its own profile entry (never `unlistedStep`), its `${PREVIEW_HOST}` must be
 * a valid host (the workflow's context job checks it is the project's `pr-<n>` preview first, with
 * executor-preview-check.mjs --target), and the result is checked by previewCheckProblems.
 */
export const PREVIEW_CHECK_STEP = "preview-check";

/** Fills `${PREVIEW_HOST}` in the step's rules; refuses a step that needs it without a valid host. */
function withPreviewHost(stepRules, previewHost) {
  const text = JSON.stringify(stepRules);
  if (!text.includes("${PREVIEW_HOST}")) return stepRules;
  if (!isPublicHost(previewHost)) throw new Error("this step needs --preview-host <host>");
  return JSON.parse(text.replaceAll("${PREVIEW_HOST}", previewHost));
}

function isPublicHost(host) {
  return Boolean(host) && host.length <= 253 && HOST.test(host) && !INTERNAL_SUFFIX.test(host);
}

/** Tools the preview check must never have: it changes nothing and searches nothing (AI-878). */
export const PREVIEW_CHECK_DENIED = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "Read(//tmp/preview-check/token)",
];

/** The one Bash rule the preview check may allow: the browser runner (preview-browser.mjs). */
export const PREVIEW_CHECK_BASH = "Bash(node /tmp/preview-check/preview-browser.mjs *)";

/**
 * Why the built settings are unsafe for a preview check, or [] when they hold: every rule in
 * PREVIEW_CHECK_DENIED denied (edits, web, subagents, the Read tool on the token file), Bash
 * allowed only by PREVIEW_CHECK_BASH and never auto-allowed, no unsandboxed or excluded commands,
 * and a sandbox whose strict network allowlist is the preview host alone. The profile is Andy's to
 * edit; this makes a loosened entry fail the run instead of starting it.
 */
export function previewCheckProblems(settings, previewHost) {
  const deny = new Set(settings.permissions?.deny ?? []);
  const problems = PREVIEW_CHECK_DENIED.filter((tool) => !deny.has(tool)).map(
    (tool) => `${tool} is not denied`,
  );
  const sandbox = settings.sandbox ?? {};
  return [...problems, ...bashProblems(settings.permissions?.allow ?? [], sandbox)].concat(
    networkProblems(sandbox, previewHost),
  );
}

/** Bash: only the runner's rule, never auto-allowed, held in the sandbox with nothing excluded. */
function bashProblems(allow, sandbox) {
  const problems = [];
  const bash = allow.filter((rule) => /^Bash\b/.test(rule));
  const onlyRunner = bash.every((rule) => rule === PREVIEW_CHECK_BASH);
  if (!onlyRunner || sandbox.autoAllowBashIfSandboxed !== false) {
    problems.push("Bash is allowed for more than the browser runner");
  }
  const held = sandbox.enabled && sandbox.failIfUnavailable;
  if (!held || sandbox.allowUnsandboxedCommands !== false) {
    problems.push("Bash is not held in the sandbox");
  }
  const excluded = sandbox.excludedCommands ?? [];
  if (!Array.isArray(excluded) || excluded.length > 0) {
    problems.push("commands are excluded from the sandbox");
  }
  return problems;
}

function networkProblems(sandbox, previewHost) {
  const network = sandbox.network ?? {};
  if (network.strictAllowlist && onlyHost(network.allowedDomains, previewHost)) return [];
  return ["the sandbox's network reaches more than the preview host"];
}

function requireSafePreview(settings, previewHost) {
  const problems = previewCheckProblems(settings, previewHost);
  if (problems.length > 0) {
    throw new Error(`unsafe ${PREVIEW_CHECK_STEP} profile: ${problems.join("; ")}`);
  }
}

function onlyHost(domains, host) {
  return Array.isArray(domains) && domains.length === 1 && domains[0] === host;
}

/** Refuses a preview check before its rules are built: no entry of its own, or no valid host. */
function requirePreviewStep(profile, step, previewHost) {
  if (!Object.hasOwn(profile.steps, step)) {
    throw new Error(`the ${step} step needs its own entry in the profile`);
  }
  if (!isPublicHost(previewHost)) throw new Error(`the ${step} step needs --preview-host <host>`);
}

/**
 * AI-1307 (R-AI-857): the integrator runs the project's e2e command in a shell. It starts with no
 * click from Andy, so its entry must keep that shell in the build sandbox and give it no other
 * way to change or reach anything; integrateProblems refuses a loosened entry.
 */
export const INTEGRATE_STEP = "integrate";

/** The tools an integrate task never gets: edits, the web and subagents. */
export const INTEGRATE_DENIED = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
];

/** The tools an integrate task may be allowed, Bash only through the sandbox. */
const INTEGRATE_ALLOWED = new Set(["Read", "Glob", "Grep", "Bash"]);

/**
 * Why the built settings are unsafe for an integrate task, or [] when they hold: every tool in
 * INTEGRATE_DENIED denied, nothing allowed but INTEGRATE_ALLOWED, Bash held in a sandbox that
 * can't be skipped, with nothing excluded, a strict network allowlist and the credential scrub.
 */
export function integrateProblems(settings) {
  const sandbox = settings.sandbox ?? {};
  return [
    ...integrateToolProblems(settings.permissions ?? {}),
    ...heldSandboxProblems(sandbox),
    ...scrubProblems(sandbox),
  ];
}

/** Every INTEGRATE_DENIED tool denied; nothing allowed beyond INTEGRATE_ALLOWED. */
function integrateToolProblems({ allow = [], deny = [] }) {
  const denied = new Set(deny);
  const problems = INTEGRATE_DENIED.filter((tool) => !denied.has(tool)).map(
    (tool) => `${tool} is not denied`,
  );
  const extra = allow.filter((rule) => !INTEGRATE_ALLOWED.has(rule));
  if (extra.length > 0) problems.push(`it allows more than Read, Glob, Grep and Bash: ${extra}`);
  return problems;
}

/** Bash held in a sandbox that can't be skipped, nothing excluded, a strict network allowlist. */
function heldSandboxProblems(sandbox) {
  const problems = [];
  const held = sandbox.enabled && sandbox.failIfUnavailable;
  if (!held || sandbox.allowUnsandboxedCommands !== false) {
    problems.push("Bash is not held in the sandbox");
  }
  const excluded = sandbox.excludedCommands ?? [];
  if (!Array.isArray(excluded) || excluded.length > 0) {
    problems.push("commands are excluded from the sandbox");
  }
  const network = sandbox.network ?? {};
  if (!network.strictAllowlist || !network.allowManagedDomainsOnly) {
    problems.push("the sandbox's network isn't a strict allowlist");
  }
  return problems;
}

/** Every INTEGRATE_SCRUBBED credential denied to sandboxed commands. */
function scrubProblems(sandbox) {
  const envVars = sandbox.credentials?.envVars ?? [];
  const scrubbed = new Set(envVars.filter((v) => v.mode === "deny").map((v) => v.name));
  const unscrubbed = INTEGRATE_SCRUBBED.filter((name) => !scrubbed.has(name));
  return unscrubbed.length > 0 ? [`credentials not denied: ${unscrubbed.join(", ")}`] : [];
}

/** The credentials the integrate sandbox must deny, at least: the model's and GitHub's. */
const INTEGRATE_SCRUBBED = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];

/** The steps whose built settings are checked before use: preview-check and integrate. */
function requireSafeStep(step, settings, previewHost) {
  if (step === PREVIEW_CHECK_STEP) requireSafePreview(settings, previewHost);
  if (step === INTEGRATE_STEP) requireSafeIntegrate(settings);
}

function requireSafeIntegrate(settings) {
  const problems = integrateProblems(settings);
  if (problems.length > 0) {
    throw new Error(`unsafe ${INTEGRATE_STEP} profile: ${problems.join("; ")}`);
  }
}

/** A step that must never fall back to `unlistedStep`: its own entry holds its shell. */
function requireOwnEntry(profile, step) {
  if (!Object.hasOwn(profile.steps, step)) {
    throw new Error(`the ${step} step needs its own entry in the profile`);
  }
}

/** The steps that edit the checkout: never read-only by default, and refused without their rules. */
export const WRITE_STEPS = new Set(["build", "sync", "fix", "improve"]);

/** A step's name, as the workflow's context job checks it. */
export const STEP_NAME = /^[a-z][a-z-]{0,31}$/;

/**
 * ADR-0224: a step with no entry of its own runs under `unlistedStep` (read-only tools), so a new
 * read-only procedure needs no profile or workflow edit. A write step or a bad name is refused.
 */
function unlistedRules(profile, step) {
  if (WRITE_STEPS.has(step) || !STEP_NAME.test(step) || !profile.unlistedStep) {
    throw new Error(`unknown step "${step}"`);
  }
  return profile.unlistedStep;
}

/** Characters that make a permission-rule path a glob. */
const GLOB = /[*?[\]{}]/;

/**
 * The most checkout entries the any-depth scan walks (ADR-0191): about a second of readdir at the
 * cap, far past any repo we manage. Past it the scan stops and git's list is used instead.
 */
export const MAX_SCAN_ENTRIES = 500_000;

/** Folders the scan never enters: git's own (its paths are held apart, AI-42) and dependencies. */
const SCAN_SKIP = new Set([".git", "node_modules"]);

/**
 * Every entry under `root` as `{ path, dir }` (repo-relative, `/`-separated), never through a
 * symlink, skipping SCAN_SKIP folders. Past `max` entries it returns null (the caller warns and
 * falls back to gitEntries) rather than fail every run of a large project.
 */
export function checkoutEntries(root, max = MAX_SCAN_ENTRIES) {
  const entries = [];
  const queue = [""];
  while (queue.length > 0) {
    const rel = queue.shift();
    for (const d of readdirSync(join(resolve(root), rel), { withFileTypes: true })) {
      const path = rel === "" ? d.name : `${rel}/${d.name}`;
      const dir = d.isDirectory();
      if (dir && SCAN_SKIP.has(d.name)) continue;
      entries.push({ path, dir });
      if (entries.length > max) return null;
      if (dir) queue.push(path);
    }
  }
  return entries;
}

/**
 * The checkout's tracked files (`git ls-files`), or null when git can't list them. A tracked file
 * is no secret from the agent (`git show` reads it), and denying it only breaks tools that read it
 * (a committed `.env.example` or test `.pem`), so Read anchors skip tracked paths.
 */
export function trackedFiles(root) {
  const run = spawnSync("git", ["-C", resolve(root), "ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.status !== 0) return null;
  return new Set(run.stdout.split("\0").filter((p) => p !== ""));
}

/** A regular expression for a path glob: `*` and `?` within one segment, the rest literal. */
function segmentGlob(name) {
  const body = name
    .split("")
    .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^(?:.*/)?${body}$`);
}

/**
 * The profile's any-depth rules (a Read or Edit path starting with `//` then `**`, optionally
 * ending in a folder wildcard) as anchored rules for the sandbox (AI-677): one per checkout entry
 * matching the name at any depth (a folder rule only a folder), plus, for an Edit rule whose name has no glob, the checkout root's own path even if it
 * is absent, so Bash can't create it. `.git` is left to the sandbox's own .git paths (AI-42). An
 * absent root folder or file is made empty before the agent (--make-dirs; AI-1405), except the
 * files in KEEP_PLACEHOLDER_FILES, whose placeholder the collect step drops (SANDBOX_PLACEHOLDERS
 * in executor-publish.mjs). A Read rule
 * skips `tracked` paths (see trackedFiles).
 */
export function anchoredRules(deny, root, entries, tracked = new Set()) {
  const anchor = `/${resolve(root)}`.replace(/\/+$/, "");
  const rules = [];
  for (const rule of deny) {
    const m = /^(Read|Edit)\(\/\/\*\*\/(.+)\)$/.exec(rule);
    if (!m) continue;
    const [, kind, rest] = m;
    const dir = rest.endsWith("/**");
    const name = dir ? rest.slice(0, -3) : rest;
    if (name.includes("**") || name.split("/").some((p) => p === "" || p === "." || p === "..")) {
      continue;
    }
    if (name === ".git" || name.startsWith(".git/")) continue;
    const suffix = dir ? "/**" : "";
    const re = segmentGlob(name);
    const isTracked = (path) =>
      tracked.has(path) || (dir && [...tracked].some((t) => t.startsWith(`${path}/`)));
    const paths = entries
      .filter((e) => (!dir || e.dir) && re.test(e.path))
      .map((e) => e.path)
      .filter((path) => kind === "Edit" || !isTracked(path));
    if (kind === "Edit" && !GLOB.test(name)) paths.push(name);
    for (const path of new Set(paths)) rules.push(`${kind}(${anchor}/${path}${suffix})`);
  }
  return rules;
}

/**
 * AI-964 (ADR-0405): the public, read-only registries a stack needs, added to a sandboxed step's
 * network allowlist when a file of that stack is in the checkout. npm is always on (profile.json).
 * No credential goes with them: the sandbox unsets every token, and Docker Hub's and ghcr.io's
 * pull tokens are anonymous. Docker Hub's image layers (its CDN) are left off: a digest needs the
 * manifest only, and pulling images is out of scope.
 */
export const STACK_REGISTRIES = [
  {
    stack: "go",
    file: /^go\.mod$/,
    hosts: ["proxy.golang.org", "sum.golang.org"],
  },
  {
    stack: "python",
    file: /^(pyproject\.toml|requirements[^/]*\.txt|setup\.py|setup\.cfg|Pipfile|Pipfile\.lock|poetry\.lock|uv\.lock)$/,
    hosts: ["pypi.org", "files.pythonhosted.org"],
  },
  {
    stack: "containers",
    file: /^(Dockerfile|Containerfile|[^/]+\.(Dockerfile|dockerfile)|(Dockerfile|Containerfile)\.[^/]+|(docker-)?compose(\.[^/]+)?\.ya?ml)$/,
    hosts: ["registry-1.docker.io", "auth.docker.io", "gcr.io", "ghcr.io", "mcr.microsoft.com"],
  },
];

/** The registry hosts the checkout's files call for (STACK_REGISTRIES), in table order. */
export function stackRegistryHosts(entries) {
  const names = new Set(entries.filter((e) => !e.dir).map((e) => e.path.split("/").pop()));
  const hosts = [];
  for (const { file, hosts: stackHosts } of STACK_REGISTRIES) {
    if ([...names].some((name) => file.test(name))) hosts.push(...stackHosts);
  }
  return hosts;
}

/** Adds the checkout's stack registries to a sandbox's network allowlist, each host once. */
function withStackRegistries(sandbox, entries) {
  if (!sandbox.network) return;
  const allowed = sandbox.network.allowedDomains ?? [];
  sandbox.network.allowedDomains = [...new Set([...allowed, ...stackRegistryHosts(entries)])];
}

/**
 * A step's `sandboxFrom` names another step whose sandbox it runs in, so the two can't drift
 * (AI-1307: integrate runs in build's). That step must have its own sandbox, not borrow one.
 */
function withSandboxFrom(profile, stepRules) {
  if (!Object.hasOwn(stepRules, "sandboxFrom")) return stepRules;
  const { sandboxFrom, ...rules } = stepRules;
  const source = Object.hasOwn(profile.steps, sandboxFrom) ? profile.steps[sandboxFrom] : null;
  if (!source?.sandbox || Object.hasOwn(rules, "sandbox")) {
    throw new Error(`sandboxFrom "${sandboxFrom}" names no step with a sandbox of its own`);
  }
  return { ...rules, sandbox: JSON.parse(JSON.stringify(source.sandbox)) };
}

/** The step's own rules (or its alias's, or `unlistedStep`'s) with its hosts filled in. */
function stepRulesFor(profile, step, { verifyHost, previewHost }) {
  if (step === PREVIEW_CHECK_STEP) requirePreviewStep(profile, step, previewHost);
  if (step === INTEGRATE_STEP) requireOwnEntry(profile, step);
  const rulesFor = Object.hasOwn(STEP_ALIASES, step) ? STEP_ALIASES[step] : step;
  const found = Object.hasOwn(profile.steps, rulesFor)
    ? withSandboxFrom(profile, profile.steps[rulesFor])
    : unlistedRules(profile, step);
  return withPreviewHost(withVerifyHost(found, verifyHost), previewHost);
}

/**
 * Every step that edits, but build, gets an Edit deny per BUILD_ONLY_GLOBS entry (ADR-0643), but
 * those `liftable` says match a file a fix's PR changes.
 */
function withBuildOnlyDenies(settings, step, liftable) {
  if (!WRITE_STEPS.has(step) || step === "build") return settings;
  const denies = BUILD_ONLY_GLOBS.filter(
    (glob) => FIX_DENIED_GLOBS.includes(glob) || !liftable([`//${glob}`]),
  ).map((glob) => `Edit(//${glob})`);
  settings.permissions.deny = [...(settings.permissions.deny ?? []), ...denies];
  return settings;
}

export function buildProfile({
  profile,
  step,
  codeowners = "",
  root,
  verifyHost = "",
  previewHost = "",
  prFiles = [],
  scan = () => ({ entries: [], tracked: new Set() }),
}) {
  const preview = step === PREVIEW_CHECK_STEP;
  const stepRules = stepRulesFor(profile, step, { verifyHost, previewHost });
  // AI-1471: only a fix, and only for the files its own PR changes.
  const liftable = (paths) =>
    step === "fix" && matchesPrFile(paths, root ?? process.cwd(), prFiles);
  const base = JSON.parse(JSON.stringify(profile.settings));
  const settings = withBuildOnlyDenies(base, step, liftable);
  const anchored = [];
  if (stepRules.sandbox) {
    settings.sandbox = withRoot(stepRules.sandbox, root ?? process.cwd());
    const { entries, tracked } = scan();
    // The preview check's browser reaches the preview host only: no registry joins it.
    if (!preview) withStackRegistries(settings.sandbox, entries);
    anchored.push(
      ...anchoredRules(settings.permissions.deny ?? [], root ?? process.cwd(), entries, tracked),
    );
  }
  const ownedPaths = codeownersPatterns(KEPT_PATH_STEPS.has(step) ? "" : codeowners)
    .filter((p) => !CATCH_ALL.has(p))
    .map((p) => toRulePaths(p, root))
    .filter((paths) => !liftable(paths))
    .flat();
  const permissions = settings.permissions;
  permissions.allow = [...new Set([...(permissions.allow ?? []), ...stepRules.allow])];
  permissions.deny = [
    ...new Set([
      ...(permissions.deny ?? []),
      ...(stepRules.deny ?? []),
      ...ownedPaths.map((path) => `Edit(${path})`),
      ...anchored,
    ]),
  ];
  requireSafeStep(step, settings, previewHost);
  return settings;
}

/**
 * The directories, relative to `root`, that the settings' Edit denies name as whole directories:
 * `x` for a rule path `//<root>/x/**` (CODEOWNERS folders). Only these anchored paths reach the
 * sandbox as write denies: the profile's own `//**`-prefixed rules bind the Edit tool, not
 * sandboxed Bash (sandbox-self-test, AI-661), so they get no placeholder. A path also
 * denied on its own (a CODEOWNERS file pattern gives both `x` and `x/**`) may be a file, and a
 * glob names no one directory: neither is listed.
 */
export function denyDirs(settings, root) {
  const anchor = `/${resolve(root)}/`.replace(/\/+$/, "/");
  const denied = new Set(
    (settings.permissions?.deny ?? [])
      .map((rule) => /^Edit\((.*)\)$/.exec(rule)?.[1])
      .filter((path) => typeof path === "string"),
  );
  const dirs = new Set();
  for (const path of denied) {
    if (!path.endsWith("/**")) continue;
    const base = path.slice(0, -3);
    if (denied.has(base)) continue;
    if (!base.startsWith(anchor)) continue;
    const rel = base.slice(anchor.length);
    if (
      rel === "" ||
      GLOB.test(rel) ||
      rel.split("/").some((p) => p === "" || p === "." || p === "..")
    ) {
      continue;
    }
    dirs.add(rel);
  }
  return [...dirs].sort();
}

/**
 * Makes each directory under `root`, one level at a time, never through a symlink or a file:
 * where a level is either, that directory is skipped (the sandbox still denies it). Returns the
 * directories made, relative to `root`.
 */
export function makeDenyDirs(root, dirs) {
  const made = [];
  for (const dir of dirs) {
    let path = resolve(root);
    for (const part of dir.split("/")) {
      path = join(path, part);
      try {
        mkdirSync(path);
        made.push(relative(resolve(root), path).split(sep).join("/"));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        // Already there: go on only into a real directory.
        if (!lstatSync(path).isDirectory()) break;
      }
    }
  }
  return made;
}

/**
 * AI-1405: root-anchored file denies kept as sandbox placeholders, not made empty: tools read these
 * at start, and an empty one changes what they do (an empty `.mcp.json` is bad JSON, an empty
 * `.terraform-version` names no version). Their placeholders are listed in SANDBOX_PLACEHOLDERS
 * (executor-publish-paths.mjs) and the managed `.prettierignore`. `.claude/` is skipped as a whole.
 */
export const KEEP_PLACEHOLDER_FILES = new Set([".mcp.json", ".terraform-version"]);

/**
 * AI-1405: the files, relative to `root`, that the settings' Edit denies name one by one, with no
 * glob: `x` for a rule path `//<root>/x` (a CODEOWNERS file pattern such as `/CLAUDE.md`, or the
 * profile's root `CODEOWNERS`, AI-677). A path also denied as `x/**` is still listed: CODEOWNERS
 * gives a file pattern both. Folders are denyDirs'.
 */
export function denyFiles(settings, root) {
  const anchor = `/${resolve(root)}/`.replace(/\/+$/, "/");
  const files = new Set();
  for (const rule of settings.permissions?.deny ?? []) {
    const path = /^Edit\((.*)\)$/.exec(rule)?.[1];
    if (typeof path !== "string" || !path.startsWith(anchor)) continue;
    const rel = path.slice(anchor.length);
    const parts = rel.split("/");
    if (
      rel === "" ||
      GLOB.test(rel) ||
      parts.some((p) => p === "" || p === "." || p === "..") ||
      parts[0] === ".git" ||
      parts[0] === ".claude" ||
      KEEP_PLACEHOLDER_FILES.has(rel)
    ) {
      continue;
    }
    files.add(rel);
  }
  return [...files].sort();
}

/** One `.git/info/exclude` line matching exactly `path` from the checkout root. */
function excludeLine(path) {
  return `/${path.replace(/[\\*?[\]!#]/g, "\\$&").replace(/ $/, "\\ ")}`;
}

/**
 * AI-1405: makes each absent denied file under `root` empty, with any folders above it, never
 * through a symlink or a file, and lists each in `.git/info/exclude` so git never shows or collects
 * it. For an absent anchored deny path Claude Code's sandbox binds an unreadable placeholder, which
 * `prettier --check .` fails on with EACCES (MEDI lacks CLAUDE.md and the ADR-0124 files its
 * CODEOWNERS names); a real empty file is bound read-only instead: readable, still not writable.
 * The sandbox denies writes to `.git/info`, so the agent can't undo the exclude. Without a real
 * `.git` folder nothing is made (the placeholder stays). Returns the files made.
 */
export function makeDenyFiles(root, files) {
  const base = resolve(root);
  const git = join(base, ".git");
  if (!existsSync(git) || !lstatSync(git).isDirectory()) return [];
  const info = join(git, "info");
  try {
    mkdirSync(info);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (!lstatSync(info).isDirectory()) return [];
  const made = [];
  for (const file of files) {
    const parts = file.split("/");
    let dir = base;
    let ok = true;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      try {
        mkdirSync(dir);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (!lstatSync(dir).isDirectory()) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    let fd;
    try {
      // O_EXCL: an existing file, or a symlink at the path, is left as it is.
      fd = openSync(
        join(dir, parts.at(-1)),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      );
    } catch (error) {
      if (error.code === "EEXIST") continue;
      throw error;
    }
    closeSync(fd);
    made.push(file);
  }
  if (made.length > 0) {
    // O_NOFOLLOW: a symlink at the exclude file fails the step rather than write elsewhere.
    const fd = openSync(
      join(info, "exclude"),
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      writeSync(
        fd,
        `\n# Empty stand-ins for absent denied files (AI-1405)\n${made.map(excludeLine).join("\n")}\n`,
      );
    } finally {
      closeSync(fd);
    }
  }
  return made;
}

/**
 * The checkout's entries as git lists them: tracked files with their parent folders, and untracked
 * or ignored paths (`--others --directory`: an untracked folder is one entry, so the list stays
 * small). The fallback past the scan cap: nested protected names inside an untracked folder are
 * missed, the rest stay anchored. Throws if git can't list the checkout (the run fails closed).
 */
export function gitEntries(root) {
  const run = spawnSync(
    "git",
    ["-C", resolve(root), "ls-files", "-z", "--cached", "--others", "--directory"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (run.status !== 0) throw new Error("git can't list the checkout to anchor protected paths");
  const dirs = new Set();
  const files = new Set();
  for (const raw of run.stdout.split("\0")) {
    if (raw === "") continue;
    const isDir = raw.endsWith("/");
    const path = raw.replace(/\/+$/, "");
    const parts = path.split("/");
    if (parts.some((p) => SCAN_SKIP.has(p))) continue;
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    (isDir ? dirs : files).add(path);
  }
  return [
    ...[...dirs].map((path) => ({ path, dir: true })),
    ...[...files].filter((f) => !dirs.has(f)).map((path) => ({ path, dir: false })),
  ];
}

/** The scan for anchoredRules; past the cap it warns and falls back to git's list. */
function scanCheckout(root) {
  let entries = checkoutEntries(root);
  if (entries === null) {
    process.stderr.write(
      `executor-profile: warning: over ${MAX_SCAN_ENTRIES} checkout entries; protected paths are ` +
        "anchored from git's list of the checkout instead (AI-677)\n",
    );
    entries = gitEntries(root);
  }
  // No git list: every match counts as untracked, so Read anchors deny it.
  return { entries, tracked: trackedFiles(root) ?? new Set() };
}

/**
 * `--make-dirs`: makes the absent denied folders and files under `root` (AI-661, AI-1405) and
 * returns them, folders first, each also passed to `emit` as a line. AI-1417: git ignores the stand-in files, so the pre-agent manifest
 * (`git ls-files`) misses them and the placeholder drop after the sandbox check would delete a
 * listed name (`CODEOWNERS`); with `standIns`, the files are also written there, NUL-separated,
 * for the workflow to add to the manifest.
 */
export function makeDirs({ settings, root, standIns, emit = () => {} }) {
  const dirs = makeDenyDirs(root, denyDirs(settings, root));
  const files = makeDenyFiles(root, denyFiles(settings, root));
  if (standIns) writeFileSync(standIns, files.map((f) => `${f}\0`).join(""));
  const made = [...dirs, ...files];
  for (const path of made) emit(`${path}\n`);
  return made;
}

function makeDirsMain(values) {
  if (!values.settings) throw new Error("--make-dirs needs --settings");
  const settings = JSON.parse(readFileSync(values.settings, "utf8"));
  const root = values.root ?? process.cwd();
  makeDirs({ settings, root, standIns: values["stand-ins"], emit: (p) => process.stdout.write(p) });
}

function main() {
  const { values } = parseArgs({
    options: {
      "make-dirs": { type: "boolean" },
      "stand-ins": { type: "string" },
      settings: { type: "string" },
      step: { type: "string" },
      out: { type: "string" },
      codeowners: { type: "string" },
      root: { type: "string" },
      profile: { type: "string" },
      "verify-host": { type: "string" },
      "preview-host": { type: "string" },
      "pr-files": { type: "string" },
    },
  });
  if (values["make-dirs"]) return makeDirsMain(values);
  if (!values.step || !values.out) throw new Error("--step and --out are required");
  const profile = JSON.parse(readFileSync(values.profile ?? DEFAULT_PROFILE, "utf8"));
  const codeowners =
    values.codeowners && existsSync(values.codeowners)
      ? readFileSync(values.codeowners, "utf8")
      : "";
  const settings = buildProfile({
    profile,
    step: values.step,
    codeowners,
    root: values.root ?? process.cwd(),
    verifyHost: values["verify-host"] ?? "",
    previewHost: values["preview-host"] ?? "",
    prFiles: readPaths(values["pr-files"]),
    scan: () => scanCheckout(values.root ?? process.cwd()),
  });
  writeFileSync(values.out, `${JSON.stringify(settings, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`executor-profile: ${error.message}\n`);
    process.exitCode = 1;
  }
}
