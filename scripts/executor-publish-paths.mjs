// Executor publish (ADR-0063), path rules: which changed paths a run may publish (protected,
// denied and kept paths), the tooling and install-input files it flags, and the sandbox
// placeholders the agent job drops. Split out of executor-publish.mjs (AI-1101), which re-exports
// every name here.
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { globToRegExp } from "./executor-globs.mjs";
import { BUILD_ONLY_GLOBS, FIX_DENIED_GLOBS, codeownersPatterns } from "./executor-profile.mjs";

export { globToRegExp };

/** Caps on one build run's change (ADR-0028). */
export const MAX_CHANGED_FILES = 200;

/**
 * What a sync and an agent delete may not change (repo-relative globs), nor a fix in a file its PR
 * doesn't change (`fixRefusals`): what an Improve run may not (`improveGlobs`), and every pattern
 * CODEOWNERS lists (the kept paths, ADR-0124); a catch-all `*` line, if a repo still has one, is
 * skipped, since it would protect every file.
 */
export function protectedGlobs(profile, codeowners) {
  return [...new Set([...improveGlobs(profile), ...keptGlobs(codeowners)])];
}

/**
 * What an Improve run may not change: the profile's denies, and what only a build may change
 * (BUILD_ONLY_GLOBS: `.github/`, `platform/actions/` and `infra/`), whatever the repo's CODEOWNERS says.
 */
export function improveGlobs(profile) {
  return [...new Set([...deniedGlobs(profile), ...BUILD_ONLY_GLOBS])];
}

/**
 * The profile's any-depth Edit denies as globs (rules like Edit of //, two stars, /x): refused at
 * every publish, kept or not (AI-873). A build's publish refuses only these.
 */
export function deniedGlobs(profile) {
  return profile.settings.permissions.deny
    .map((rule) => /^Edit\(\/\/\*\*\/(.+)\)$/.exec(rule)?.[1])
    .filter((p) => p !== undefined)
    .map((p) => `**/${p}`);
}

/** Globs for every pattern CODEOWNERS lists (the kept paths, ADR-0124), but a catch-all `*`. */
export function keptGlobs(codeowners) {
  return codeownersPatterns(codeowners)
    .filter((p) => !["*", "/*", "**", "/**"].includes(p))
    .flatMap((p) => {
      const dir = p.endsWith("/");
      const body = p.replace(/^\/+|\/+$/g, "");
      const anchored = p.replace(/\/+$/, "").includes("/");
      const glob = anchored ? body : `**/${body}`;
      return dir || glob.endsWith("/**")
        ? [`${glob.replace(/\/\*\*$/, "")}/**`]
        : [glob, `${glob}/**`];
    });
}

/**
 * The changed paths CODEOWNERS keeps (AI-873, ADR-0413). A build publishes them, once the
 * profile's denies have passed, on a PR only Andy merges: the gate holds any PR with a kept path.
 */
export function keptChanges(entries, codeowners) {
  const patterns = keptGlobs(codeowners).map(globToRegExp);
  return entries.map((e) => e.path).filter((p) => patterns.some((re) => re.test(p)));
}

/**
 * The changed GitHub Actions workflow files (AI-1281): GitHub refuses a push that changes one
 * unless the token has workflows write. Only the repo root's `.github/workflows/` counts.
 */
export function workflowChanges(entries) {
  return entries.map((e) => e.path).filter((p) => p.startsWith(".github/workflows/"));
}

/** Entries of `git diff --raw -z --no-renames`: { srcMode, dstMode, status, path }. */
export function parseRaw(text) {
  const parts = text.split("\0").filter((p) => p !== "");
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [srcMode, dstMode, , , status] = parts[i].replace(/^:/, "").split(" ");
    entries.push({ srcMode, dstMode, status, path: parts[i + 1] });
  }
  return entries;
}

/** Reasons the change can't be pushed; empty when it can. */
export function checkChange(entries, globs) {
  const reasons = [];
  if (entries.length === 0) reasons.push("the change is empty");
  if (entries.length > MAX_CHANGED_FILES) {
    reasons.push(
      `${entries.length} files changed; the cap is ${MAX_CHANGED_FILES}. Split the ticket so each part changes fewer files (or leave out generated and bulk-moved files).`,
    );
  }
  const patterns = globs.map((g) => [g, globToRegExp(g)]);
  for (const e of entries) {
    if (e.dstMode === "120000" || e.srcMode === "120000") reasons.push(`${e.path}: a symlink`);
    if (e.dstMode === "160000" || e.srcMode === "160000") reasons.push(`${e.path}: a submodule`);
    const hit = patterns.find(([, re]) => re.test(e.path));
    if (hit) {
      reasons.push(
        `${e.path}: protected (${hit[0]}); an agent build can't change it, so the ticket must leave it out or Andy makes that change by hand`,
      );
    }
  }
  return reasons;
}

/**
 * Reasons a fix's change can't be pushed (AI-1471, ADR-0731). The profile's own denies and
 * FIX_DENIED_GLOBS hold for every file. A file only a build may change, or that CODEOWNERS lists, is refused unless the PR
 * already changes that same file (`prFiles`, a Set of paths), so a fix never adds an owner-merge
 * file to a PR.
 */
export function fixRefusals({ entries, profile, codeowners, prFiles }) {
  const denied = [...deniedGlobs(profile), ...FIX_DENIED_GLOBS];
  const ownerOnly = protectedGlobs(profile, codeowners)
    .filter((g) => !denied.includes(g))
    .map((g) => [g, globToRegExp(g)]);
  const reasons = checkChange(entries, denied);
  for (const { path } of entries) {
    if (prFiles.has(path)) continue;
    const hit = ownerOnly.find(([, re]) => re.test(path));
    if (hit) {
      reasons.push(
        `${path}: protected (${hit[0]}); a fix task can change it only when the PR already does`,
      );
    }
  }
  return reasons;
}

/**
 * Tooling and dependency files: they run in CI and on Andy's machine when he checks out the
 * branch. Allowed, but flagged on the PR and the Run. The gate treats them as protected paths and
 * keeps its own copy (`TOOLING_GLOBS` in packages/domain/src/gate.ts): a test holds the two equal.
 */
export const TOOLING_GLOBS = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/pnpm-workspace.yaml",
  "**/lefthook.yml",
  "**/.lefthook.yml",
  "**/.gitattributes",
  "**/.nvmrc",
  "**/.node-version",
  "**/tsconfig*.json",
  "**/*.config.{js,cjs,mjs,ts,cts,mts,json}",
  "**/.prettierrc*",
  "**/.eslintrc*",
  "**/Makefile",
  "**/Dockerfile",
];

/** The changed paths that are tooling or dependency files. */
export function toolingFiles(entries) {
  const patterns = TOOLING_GLOBS.flatMap(expandBraces).map(globToRegExp);
  return entries.map((e) => e.path).filter((p) => patterns.some((re) => re.test(p)));
}

/**
 * AI-1171: the template's `preview.yml` `paths-ignore`. A PR changing only these gets no preview,
 * so no preview check would ever mark it ready: it must not open as draft. Keep in step with
 * template/.github/workflows/preview.yml (a test reads it).
 */
export const PREVIEW_IGNORED_GLOBS = ["docs/**", "infra/**", "**/*.md"];

/** Whether a change gets a PR preview: some changed path isn't in `PREVIEW_IGNORED_GLOBS`. */
export function getsPreview(entries) {
  const patterns = PREVIEW_IGNORED_GLOBS.map(globToRegExp);
  return entries.some((e) => !patterns.some((re) => re.test(e.path)));
}

function expandBraces(glob) {
  const m = /^(.*)\{([^}]+)\}(.*)$/.exec(glob);
  return m ? m[2].split(",").map((alt) => `${m[1]}${alt}${m[3]}`) : [glob];
}

/**
 * Files the dependency install (outside the sandbox) and the toolchain setup read (AI-72). A sync
 * run installs from the merged tree, so these must be exactly as on the default branch: then the
 * install sees only files a person merged, as a build run's does. Repo-relative globs.
 */
export const INSTALL_INPUT_GLOBS = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/.pnpmfile.cjs",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/.nvmrc",
  "**/.node-version",
];

/** The changed paths (vs the default branch) that the install or toolchain setup reads. */
export function installDrift(paths) {
  const patterns = INSTALL_INPUT_GLOBS.map(globToRegExp);
  return [...new Set(paths)].filter((p) => patterns.some((re) => re.test(p))).sort();
}

/**
 * Files Claude Code's sandbox write-protects in the checkout (AI-42, ADR-0071). On Linux it holds a
 * denial on a missing file by binding a 0-byte read-only placeholder there and is meant to remove
 * it afterwards; the 2026-11-06 proof left the first seven behind. The rest are the documented
 * protected files (code.claude.com/docs/en/sandboxing#protected-paths), then the profile's
 * root-anchored file denies (AI-677: executor-profile.mjs anchoredRules). Repo-relative.
 */
export const SANDBOX_PLACEHOLDERS = [
  ".gitmodules",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  "package-lock.json",
  "yarn.lock",
  ".gitconfig",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".terraform-version",
  "CODEOWNERS",
];

/**
 * The sandbox placeholders to drop before the change is collected: listed paths that are empty
 * regular files and weren't in the workspace before the agent. `stat(path)` returns
 * `{ file, size }` or null; `before` is the set of paths that existed before the agent.
 */
export function sandboxPlaceholders({ before, stat }) {
  return SANDBOX_PLACEHOLDERS.filter((path) => {
    if (before.has(path)) return false;
    const s = stat(path);
    return s !== null && s.file && s.size === 0;
  }).sort();
}

/**
 * Deletes the sandbox placeholders from the (hostile) checkout `root` and logs each one.
 * `manifest` is the NUL-separated file list taken before the agent ran; without it nothing is
 * dropped and this throws, so the step fails rather than guess. Symlinks and paths below a
 * symlinked directory are never followed or deleted.
 */
export function dropSandboxPlaceholders({ root, manifest, emit }) {
  let listed;
  try {
    listed = readFileSync(manifest, "utf8");
  } catch (err) {
    throw new Error(`No pre-agent workspace manifest at ${manifest}: ${err.message}`, {
      cause: err,
    });
  }
  const before = new Set(listed.split("\0").filter((p) => p !== ""));
  const base = realpathSync(root);
  const stat = (path) => {
    const abs = join(base, path);
    try {
      if (realpathSync(dirname(abs)) !== resolve(base, dirname(path))) return null;
      const s = lstatSync(abs);
      return { file: s.isFile(), size: s.size };
    } catch {
      return null;
    }
  };
  const dropped = sandboxPlaceholders({ before, stat });
  for (const path of dropped) {
    unlinkSync(join(base, path));
    emit(`Dropped sandbox placeholder ${path} (empty, not there before the agent).`);
  }
  return dropped;
}
