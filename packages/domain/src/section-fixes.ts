import {
  SECTION_FIX_REASON_MAX,
  type PendingSectionChange,
  type Project,
  type SectionId,
  type SectionPage,
  type SectionProposalRow,
} from "@andy/contracts";

/**
 * Reviewing pending section changes (AI-1289, ADR-0614). Each change remembers the section text
 * it was written against (`base`), so the page can show a line diff and the system can tell when
 * the default branch moved on. A stale weekly-review fix is dropped (the next review proposes
 * again from the new text); an owner's or a chat's stale change is kept and marked, never dropped.
 */

/** Line endings and the blank lines around the text don't count as a change. */
export const sectionNorm = (text: string | null | undefined): string =>
  (text ?? "").replace(/\r\n/g, "\n").trim();

/** A review finding's title as a fix's `reason`: one line, cut at the cap. */
export function fixReason(title: string | null | undefined): string | null {
  const line = (title ?? "").replace(/\s+/g, " ").trim();
  return line ? line.slice(0, SECTION_FIX_REASON_MAX) : null;
}

/**
 * Whether the section on the default branch (`current`, as the page read shows it; null when
 * missing) has moved on from the text the change was written against. False when the change has
 * no recorded base (saved before AI-1289, or over the cap) or the current text was cut.
 */
export function isSectionStale(
  change: Pick<PendingSectionChange, "base">,
  current: string | null,
  truncated = false,
): boolean {
  if (change.base === undefined || truncated) return false;
  return sectionNorm(change.base) !== sectionNorm(current);
}

/** The change's text is already what the default branch holds: nothing left to send. */
export function isApplied(
  change: Pick<PendingSectionChange, "markdown">,
  current: string | null,
): boolean {
  return sectionNorm(change.markdown) === sectionNorm(current);
}

/**
 * Whether a page read should drop this change: a weekly-review fix whose section moved on or
 * already holds it. An owner's, a chat's or a first-fill change is never dropped on a read.
 */
export function dropOnRead(
  change: Pick<PendingSectionChange, "source" | "base" | "markdown">,
  current: string | null,
  truncated: boolean,
): boolean {
  if (change.source !== "review" || truncated) return false;
  return isApplied(change, current) || isSectionStale(change, current);
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/** Lines past which the diff stops matching and shows the old text out, the new text in. */
const DIFF_MAX_LINES = 2_000;

/**
 * A line diff from `before` to `after` (longest common subsequence). Section text is capped at
 * 20,000 characters, so the table stays small; past DIFF_MAX_LINES on either side it falls back to
 * every old line removed and every new line added.
 */
export function lineDiff(before: string | null, after: string | null): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    return [...a.map((text) => line("del", text)), ...b.map((text) => line("add", text))];
  }
  const lcs = lcsTable(a, b);
  const w = b.length + 1;
  const at = (i: number, j: number) => lcs[i * w + j] ?? 0;
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x !== undefined && x === y) {
      out.push(line("same", x));
      i++;
      j++;
    } else if (x !== undefined && (y === undefined || at(i + 1, j) >= at(i, j + 1))) {
      out.push(line("del", x));
      i++;
    } else {
      out.push(line("add", y ?? ""));
      j++;
    }
  }
  return out;
}

const line = (kind: DiffLine["kind"], text: string): DiffLine => ({ kind, text });

const linesOf = (text: string | null): string[] => {
  const t = sectionNorm(text);
  return t === "" ? [] : t.split("\n");
};

/** `lcs[i * (b.length + 1) + j]`: the longest common run of `a[i..]` and `b[j..]`, in lines. */
function lcsTable(a: readonly string[], b: readonly string[]): Uint16Array {
  const w = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const k = i * w + j;
      lcs[k] =
        a[i] === b[j] ? (lcs[k + w + 1] ?? 0) + 1 : Math.max(lcs[k + w] ?? 0, lcs[k + 1] ?? 0);
    }
  }
  return lcs;
}

/** How many lines a diff adds and removes, for the page's one-line summary. */
export function diffCounts(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "add") added++;
    else if (l.kind === "del") removed++;
  }
  return { added, removed };
}

/** AI-778: the project's weekly-review proposals as one inbox row; null when it has none. */
export function sectionProposalRow(
  project: Pick<Project, "id" | "key" | "name" | "pendingSectionChanges">,
): SectionProposalRow | null {
  const fixes = project.pendingSectionChanges
    .filter((c) => c.source === "review")
    .map((c) => ({ section: c.sectionId, reason: c.reason ?? null }));
  return fixes.length === 0
    ? null
    : {
        projectId: project.id,
        projectKey: project.key,
        projectName: project.name,
        sections: fixes.map((f) => f.section),
        fixes,
      };
}

/** Where a weekly review stores its section fixes (AI-778; `SectionEditService`). */
export interface ReviewFixStore {
  propose(
    projectId: string,
    sectionId: SectionId,
    markdown: string,
    reason?: string | null,
  ): Promise<boolean>;
  /** AI-1289: drops the page's earlier review fixes this run didn't propose again. */
  settleReview?(
    projectId: string,
    page: SectionPage,
    proposed: readonly SectionId[],
  ): Promise<readonly SectionId[]>;
}
