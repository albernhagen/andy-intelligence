import type { CodeHost, PendingSectionChange, Repo } from "@andy/contracts";
import { buildBriefReport } from "./brief-build";
import { BRIEF_PATH } from "./brief-render";
import { feedsBrief } from "./brief-trim";
import { DomainError } from "./errors";
import { headingRange, pathParts } from "./sections";

/**
 * A docs PR's file text (AI-740): pending section changes written into the file that backs them.
 * Out of `section-edits.ts` for its size.
 */

/** Characters all of a project's pending changes may hold together: one docs PR's cap. */
export const DOCS_PR_MAX_CHARS = 100_000;

/** A new brief's first line, as `renderBrief` starts one, before the sections fill it. */
const NEW_BRIEF = "# Project brief\n";

/** `vision-and-goals` → "Vision and goals": a heading whose GitHub anchor is `anchor` again. */
export function headingTitle(anchor: string): string {
  const text = anchor.replace(/-/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * One file's new text: `base` (the default branch's, null when absent) with each change applied.
 * A whole-file section replaces the file; a heading section replaces the text under its heading,
 * or adds the heading at the end when the file lacks it. Whole-file changes go first.
 */
export function renderDocsFile(
  base: string | null,
  changes: readonly Pick<PendingSectionChange, "path" | "markdown">[],
): string {
  const ordered = [...changes].sort(
    (a, b) => Number(pathParts(a.path).anchor !== null) - Number(pathParts(b.path).anchor !== null),
  );
  let text = base ?? "";
  for (const change of ordered) {
    const body = change.markdown.trim();
    const { anchor } = pathParts(change.path);
    if (anchor === null) {
      text = `${body}\n`;
      continue;
    }
    const range = headingRange(text, anchor);
    if (!range) {
      const head = text.trimEnd();
      text = `${head}${head ? "\n\n" : ""}## ${headingTitle(anchor)}\n\n${body}\n`;
      continue;
    }
    const lines = text.split("\n");
    const after = lines.slice(range.end);
    const rest = after.every((l) => l.trim() === "") ? [""] : ["", ...after];
    text = [...lines.slice(0, range.start), "", body, ...rest].join("\n");
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** The file a pending change is written to. */
export const fileOf = (change: Pick<PendingSectionChange, "path">) => pathParts(change.path).file;

/**
 * The new text of each file in `paths`, from the default branch's text and every pending change
 * on it; null (delete) for a file no change writes and the default branch lacks. `briefKept`
 * names the brief answers left as they were (AI-1304), when the brief is among `paths`.
 */
export async function renderDocsFiles(
  host: Pick<CodeHost, "readFile">,
  repo: Repo,
  changes: readonly PendingSectionChange[],
  paths: Set<string>,
): Promise<{ files: { path: string; content: string | null }[]; briefKept: string[] }> {
  let briefKept: string[] = [];
  const rendered = await Promise.all(
    [...paths].sort().map(async (path) => {
      const base = await host.readFile(repo.fullName, path, repo.defaultBranch);
      const mine = changes.filter((c) => fileOf(c) === path);
      // The brief follows the sections it draws on (AI-744). A repo with no brief gets one from
      // them (AI-960: the Product page is the only way to write it), under the template's
      // heading. While no change feeds it, it stays absent: deleted on an open PR that had one,
      // so a discarded section's text can't merge through the brief.
      const fed = changes.some((c) => feedsBrief(c.sectionId));
      if (path === BRIEF_PATH && base === null && mine.length === 0 && !fed) {
        return { path, content: null };
      }
      if (mine.length === 0 && path !== BRIEF_PATH) return { path, content: base };
      const start = path === BRIEF_PATH && base === null ? NEW_BRIEF : base;
      let content = mine.length > 0 ? renderDocsFile(start, mine) : (start ?? "");
      if (path === BRIEF_PATH) {
        const built = buildBriefReport(content, changes);
        content = built.text;
        briefKept = built.kept;
      }
      if (content.length > DOCS_PR_MAX_CHARS) {
        throw new DomainError(
          "section_too_long",
          `${path} would be ${content.length} characters; one file holds at most ${DOCS_PR_MAX_CHARS}`,
        );
      }
      return { path, content };
    }),
  );
  return { files: rendered, briefKept };
}
