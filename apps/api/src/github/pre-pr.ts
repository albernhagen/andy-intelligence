/**
 * Pre-PR validation for the PRs the App opens outside builds (AI-529): brief, architecture and
 * spec drafts (`proposeFile`) and baseline PRs (`proposeFiles`). A managed repo's own checks run
 * `prettier --check .` and the `release-note` check, so before the App opens a PR:
 *
 * - every proposed Markdown file is formatted with Prettier, using the target repo's own Prettier
 *   options (read from its default branch; only plain formatting options, never plugins or
 *   overrides: the config is the repo's text, so nothing in it is loaded or run);
 * - the description gets a release-note block and the required sections (`PR_SECTIONS`, AI-666)
 *   when it lacks ones that pass the check.
 *
 * Baseline files are not reformatted: they are copies of the source repo's files (drift is an
 * exact comparison, ADR-0192), checked there by Prettier and ESLint before they ship.
 */
import type { BaselineProposal, CodeHost, DocsCommit, FileProposal } from "@andy/contracts";
import { ensurePrFormat } from "@andy/domain";
import { format, type Options } from "prettier";

/** Where a repo's Prettier options are read from, in Prettier's own lookup order. */
export const PRETTIER_CONFIG_FILES = [".prettierrc", ".prettierrc.json", "package.json"] as const;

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
 * The Prettier options in one config file's text (JSON `.prettierrc`/`.prettierrc.json`, or
 * `package.json`'s `prettier` key), allowed keys only. Null when the text has no readable config
 * (YAML, a shared-config string, broken JSON), so the next file is tried.
 */
export function prettierOptions(file: string, text: string): Options | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (file === "package.json") {
    parsed = isObject(parsed) ? parsed.prettier : undefined;
  }
  if (!isObject(parsed)) return null;
  const options: Record<string, unknown> = {};
  for (const [key, ok] of Object.entries(ALLOWED)) {
    if (ok(parsed[key])) options[key] = parsed[key];
  }
  return options;
}

/** The repo's Prettier options from its default branch: the first readable config, else {}. */
export async function repoPrettierOptions(
  read: (path: string) => Promise<string | null>,
): Promise<Options> {
  for (const file of PRETTIER_CONFIG_FILES) {
    const text = await read(file).catch(() => null);
    const options = text === null ? null : prettierOptions(file, text);
    if (options) return options;
  }
  return {};
}

const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/** Markdown formatted with `options`; content Prettier can't parse is left as it is. */
export async function formatMarkdown(content: string, options: Options): Promise<string> {
  if (content.length > MAX_FORMAT_CHARS) return content;
  try {
    return await format(content, { ...options, parser: "markdown" });
  } catch {
    return content;
  }
}

/** The proposal with its Markdown files formatted and the PR format (note and sections) in its description. */
export async function prepareFileProposal(
  proposal: FileProposal,
  options: Options,
): Promise<FileProposal> {
  const content = isMarkdown(proposal.path)
    ? await formatMarkdown(proposal.content, options)
    : proposal.content;
  const extraFiles = proposal.extraFiles
    ? await Promise.all(
        proposal.extraFiles.map(async (f) =>
          isMarkdown(f.path) ? { ...f, content: await formatMarkdown(f.content, options) } : f,
        ),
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

/** Runs the pre-PR step, then opens the PR on `host`. */
export async function proposeFileChecked(host: CodeHost, fullName: string, proposal: FileProposal) {
  const repo = await host.getRepo(fullName);
  const options = repo
    ? await repoPrettierOptions((p) => host.readFile(fullName, p, repo.defaultBranch))
    : {};
  return host.proposeFile(fullName, await prepareFileProposal(proposal, options));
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
