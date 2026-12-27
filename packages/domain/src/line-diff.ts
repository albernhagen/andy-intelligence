/**
 * A line diff (AI-1289): how a pending section change differs from the section's current text,
 * for the Product and Architecture pages. Longest common subsequence over lines; past
 * `LINE_DIFF_MAX_CELLS` the table would be too big, so every old line is removed and every new
 * line added.
 */

export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

/** Old lines times new lines the diff table may hold (two 2,000-line sections). */
export const LINE_DIFF_MAX_CELLS = 4_000_000;

const linesOf = (text: string | null) => {
  const trimmed = (text ?? "").replace(/\s+$/, "");
  return trimmed === "" ? [] : trimmed.split("\n");
};

/** `before` to `after`, line by line, in order; null text is no lines. */
export function lineDiff(before: string | null, after: string | null): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  if (a.length * b.length > LINE_DIFF_MAX_CELLS) {
    return [
      ...a.map((text) => ({ kind: "removed" as const, text })),
      ...b.map((text) => ({ kind: "added" as const, text })),
    ];
  }
  const at = lcsTable(a, b);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const ai = a[i];
    const bj = b[j];
    if (ai !== undefined && ai === bj) {
      out.push({ kind: "same", text: ai });
      i++;
      j++;
    } else if (ai !== undefined && (bj === undefined || at(i + 1, j) >= at(i, j + 1))) {
      // Removed lines show before the lines that replace them.
      out.push({ kind: "removed", text: ai });
      i++;
    } else {
      out.push({ kind: "added", text: bj ?? "" });
      j++;
    }
  }
  return out;
}

/** `at(i, j)`: the longest common run of lines `a[i..]` and `b[j..]`. */
function lcsTable(a: readonly string[], b: readonly string[]): (i: number, j: number) => number {
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  const at = (i: number, j: number) => lcs[i * w + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  return at;
}
