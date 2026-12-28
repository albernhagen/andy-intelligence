/**
 * Pre-PR validation for the PRs the App opens outside builds (AI-529): brief, architecture and
 * spec drafts (`proposeFile`) and baseline PRs (`proposeFiles`). A managed repo's own checks run
 * `prettier --check .` and the `release-note` check, so before the App opens a PR:
 *
 * - every proposed Markdown file, and a root `eslint.config.js` (AI-828), is formatted with
 *   Prettier, using the target repo's own Prettier options (read from its default branch, JSON or flat YAML; only plain formatting options and
 *   the overrides that set them, never plugins: the config is the repo's text, so nothing in it
 *   is loaded or run);
 * - the description gets a release-note block and the required sections (`PR_SECTIONS`, AI-666)
 *   when it lacks ones that pass the check.
 *
 * Baseline files are not reformatted: they are copies of the source repo's files (drift is an
 * exact comparison, ADR-0192), checked there by Prettier and ESLint before they ship.
 */
import type {
  BaselineProposal,
  CodeHost,
  DocsCommit,
  FileProposal,
  ProposedPullRequest,
} from "@andy/contracts";
import { ensurePrFormat } from "@andy/domain";
import { basename, matchesGlob } from "node:path";
import { format, type Options } from "prettier";

/** Where a repo's Prettier options are read from; the first readable one wins. */
export const PRETTIER_CONFIG_FILES = [
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yaml",
  ".prettierrc.yml",
  "package.json",
] as const;

/** One `overrides` entry, its options already narrowed to the allowed ones (AI-425). */
export interface PrettierOverride {
  files: string[];
  excludeFiles: string[];
  options: Options;
}

/** A repo's Prettier config: its allowed options, plus the overrides that set any (AI-425). */
export type RepoPrettierConfig = Options & { overrides?: PrettierOverride[] };

/** Caps on the overrides read (the config is the repo's text; each pattern is matched per file). */
const MAX_OVERRIDES = 20;
const MAX_PATTERNS = 20;
const MAX_PATTERN_CHARS = 200;
/** A `.prettierrc*` longer than this is not read (a real one is a few lines). */
const MAX_CONFIG_CHARS = 20_000;

/**
 * The only options taken from the repo's config: plain layout settings that affect Markdown, each
 * checked against its allowed values or range (the config is the repo's text; an extreme width
 * would make the formatter slow in the shared API).
 */
const ALLOWED: Record<string, (v: unknown) => boolean> = {
  printWidth: (v) => Number.isInteger(v) && (v as number) >= 20 && (v as number) <= 400,
  tabWidth: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 16,
  useTabs: (v) => typeof v === "boolean",
  proseWrap: (v) => v === "always" || v === "never" || v === "preserve",
  endOfLine: (v) => v === "lf" || v === "crlf" || v === "cr" || v === "auto",
  singleQuote: (v) => typeof v === "boolean",
  embeddedLanguageFormatting: (v) => v === "auto" || v === "off",
};

/** Content larger than this is proposed as it is, unformatted (FileProposal caps it anyway). */
export const MAX_FORMAT_CHARS = 100_000;

/**
 * The Prettier config in one config file's text (JSON or flat YAML `.prettierrc*`, or
 * `package.json`'s `prettier` key), allowed keys and overrides only. Null when the text has no
 * readable config (a shared-config string, broken JSON or YAML), so the next file is tried.
 */
export function prettierOptions(file: string, text: string): RepoPrettierConfig | null {
  if (text.length > MAX_CONFIG_CHARS && file !== "package.json") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = file === "package.json" ? null : flatYaml(text);
  }
  if (file === "package.json") {
    parsed = isObject(parsed) ? parsed.prettier : undefined;
  }
  if (!isObject(parsed)) return null;
  const config: RepoPrettierConfig = allowedOptions(parsed);
  const overrides = readOverrides(parsed.overrides);
  if (overrides.length > 0) config.overrides = overrides;
  return config;
}

/** The options for one file: the config's own, then each override that matches the path. */
export function optionsFor(config: RepoPrettierConfig, path: string): Options {
  const { overrides = [], ...options } = config;
  const matches = (patterns: string[]) => patterns.some((p) => globMatches(p, path));
  for (const o of overrides) {
    if (matches(o.files) && !matches(o.excludeFiles)) Object.assign(options, o.options);
  }
  return options;
}

function allowedOptions(source: Record<string, unknown>): Options {
  const options: Record<string, unknown> = {};
  for (const [key, ok] of Object.entries(ALLOWED)) {
    if (ok(source[key])) options[key] = source[key];
  }
  return options;
}

function readOverrides(value: unknown): PrettierOverride[] {
  if (!Array.isArray(value)) return [];
  const out: PrettierOverride[] = [];
  for (const entry of value.slice(0, MAX_OVERRIDES)) {
    if (!isObject(entry) || !isObject(entry.options)) continue;
    const files = patterns(entry.files);
    const options = allowedOptions(entry.options);
    if (files.length === 0 || Object.keys(options).length === 0) continue;
    out.push({ files, excludeFiles: patterns(entry.excludeFiles), options });
  }
  return out;
}

const patterns = (value: unknown): string[] =>
  (typeof value === "string" ? [value] : Array.isArray(value) ? value : [])
    .slice(0, MAX_PATTERNS)
    .filter((p): p is string => typeof p === "string" && safePattern(p));

/**
 * Plain globs only (`*`, `**`, `?`, one `{a,b}` list): no ranges (`{1..9999999}` expands to
 * millions of patterns), no extglobs or classes, whose regexes the repo's text would shape.
 */
function safePattern(p: string): boolean {
  return (
    p.length > 0 &&
    p.length <= MAX_PATTERN_CHARS &&
    /^[\w./*?{},-]+$/.test(p) &&
    !p.includes("..") &&
    (p.match(/\{/g)?.length ?? 0) <= 1
  );
}

/** Prettier's matching: a pattern without a slash matches the file name anywhere in the repo. */
function globMatches(pattern: string, path: string): boolean {
  const p = pattern.replace(/^\.\//, "");
  try {
    return matchesGlob(p.includes("/") ? path : basename(path), p);
  } catch {
    return false;
  }
}

/**
 * A flat YAML mapping (`key: value` lines, `#` comments) as an object; indented lines (nested
 * values) are skipped. Null for anything else: no YAML library is loaded for the repo's text.
 * Also null when a key the config is read for (`overrides` or an allowed option) has a nested
 * value: reading the rest would give a partial config, so the next file is tried instead.
 */
function flatYaml(text: string): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  let nestedKey: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || raw.trim() === "---" || /^\s*#/.test(raw)) continue;
    if (/^\s/.test(raw)) {
      if (nestedKey !== null && (nestedKey === "overrides" || Object.hasOwn(ALLOWED, nestedKey)))
        return null;
      continue;
    }
    const m = /^([A-Za-z][\w-]*)\s*:(?:\s+(.*))?$/.exec(raw);
    if (!m?.[1]) return null;
    const value = (m[2] ?? "").trim();
    const readKey = m[1] === "overrides" || Object.hasOwn(ALLOWED, m[1]);
    // Inline lists, maps, block scalars, anchors and aliases aren't read: try the next file.
    if (readKey && /^[[{|>&*!]/.test(value)) return null;
    nestedKey = value === "" || value.startsWith("#") ? m[1] : null;
    out[m[1]] = yamlScalar(value);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** One YAML value: a quoted string, a boolean, an integer or a plain string; `#` starts a comment. */
function yamlScalar(value: string): unknown {
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    const rest = end < 0 ? "" : value.slice(end + 1).trim();
    return end > 0 && (rest === "" || rest.startsWith("#")) ? value.slice(1, end) : null;
  }
  const hash = value.search(/\s#/);
  const v = hash < 0 ? value : value.slice(0, hash).trim();
  if (v === "true" || v === "false") return v === "true";
  if (/^-?\d+$/.test(v)) return Number(v);
  return v;
}

/** The repo's Prettier config from its default branch: the first readable file, else {}. */
export async function repoPrettierOptions(
  read: (path: string) => Promise<string | null>,
): Promise<RepoPrettierConfig> {
  for (const file of PRETTIER_CONFIG_FILES) {
    const text = await read(file).catch(() => null);
    const options = text === null ? null : prettierOptions(file, text);
    if (options) return options;
  }
  return {};
}

const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/**
 * The one JavaScript file formatted (AI-828: the layers PR writes the root `eslint.config.js`).
 * Any other script is copied as it is.
 */
const isScript = (path: string) => path === "eslint.config.js";

/** `content` formatted with `options` and `parser`; content Prettier can't parse is left as it is. */
async function formatWith(content: string, options: Options, parser: "markdown" | "babel") {
  if (content.length > MAX_FORMAT_CHARS) return content;
  try {
    return await format(content, { ...options, parser });
  } catch {
    return content;
  }
}

/** Markdown formatted with `options`; content Prettier can't parse is left as it is. */
export async function formatMarkdown(content: string, options: Options): Promise<string> {
  return formatWith(content, options, "markdown");
}

/**
 * One proposed file formatted with the repo's options: Markdown, and the root `eslint.config.js`
 * (parsed, never run: Prettier's built-in parser, no plugins). Any other file is left as it is.
 */
export async function formatProposed(
  path: string,
  content: string,
  config: RepoPrettierConfig,
): Promise<string> {
  if (isMarkdown(path)) return formatWith(content, optionsFor(config, path), "markdown");
  if (isScript(path)) return formatWith(content, optionsFor(config, path), "babel");
  return content;
}

/** The proposal with its Markdown files and root ESLint config formatted and the PR format (note and sections) in its description. */
export async function prepareFileProposal(
  proposal: FileProposal,
  config: RepoPrettierConfig,
): Promise<FileProposal> {
  const content = await formatProposed(proposal.path, proposal.content, config);
  const extraFiles = proposal.extraFiles
    ? await Promise.all(
        proposal.extraFiles.map(async (f) => ({
          ...f,
          content: await formatProposed(f.path, f.content, config),
        })),
      )
    : undefined;
  return {
    ...proposal,
    content,
    body: ensurePrFormat(proposal.title, proposal.body),
    ...(extraFiles ? { extraFiles } : {}),
  };
}

/** A baseline proposal with the PR format in its description (its files are left as copied). */
export function prepareBaselineProposal(proposal: BaselineProposal): BaselineProposal {
  return { ...proposal, body: ensurePrFormat(proposal.title, proposal.body) };
}

/**
 * Runs the pre-PR step, then opens the PR through `open` (default: on `host`). AI-1310: the
 * connection's `open` puts the PR's ticket key first in the title, after the description is
 * formatted from the plain title, so the key never lands in the description's first line.
 */
export async function proposeFileChecked(
  host: CodeHost,
  fullName: string,
  proposal: FileProposal,
  open: (p: FileProposal) => Promise<ProposedPullRequest | null> = (p) =>
    host.proposeFile(fullName, p),
) {
  const repo = await host.getRepo(fullName);
  const config = repo
    ? await repoPrettierOptions((p) => host.readFile(fullName, p, repo.defaultBranch))
    : {};
  return open(await prepareFileProposal(proposal, config));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Formats a docs commit's Markdown with the repo's options (AI-740), then commits it on `host`. */
export async function commitDocsChecked(host: CodeHost, fullName: string, commit: DocsCommit) {
  const repo = await host.getRepo(fullName);
  const options = repo
    ? await repoPrettierOptions((p) => host.readFile(fullName, p, repo.defaultBranch))
    : {};
  const files = await Promise.all(
    commit.files.map(async (f) =>
      f.content === null ? f : { ...f, content: await formatMarkdown(f.content, options) },
    ),
  );
  return host.commitDocs(fullName, { ...commit, files });
}
