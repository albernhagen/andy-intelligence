import { RELEASE_NOTE_LIST_MAX, type ReleaseNote, type ReleaseNoteStore } from "@andy/contracts";
import type { WeeklyReviewKind } from "./weekly-reviews";

/**
 * Weekly architecture review data (AI-1034): the week's net non-test source lines per package,
 * summed from the release notes merged in the window (`ReleaseNote.codeLines`). Informs only:
 * the procedure reports it as one line of the summary, never as a finding. No GitHub read and
 * no model call: one capped release-note query per project a week.
 */

/** The window the line counts cover: the last week. */
export const CODE_LINES_WINDOW_DAYS = 7;
const DAY_MS = 86_400_000;
/** Most of a read failure's text the review is given. */
const READ_PROBLEM_MAX = 200;
/** Packages the prompt lists (ADR-0191: bounded prompt data); `packagesTotal` counts them all. */
export const CODE_LINES_PACKAGES_MAX = 50;

/** One package's lines over the window. Null counts: at least one merge's lines weren't read. */
export interface PackageWeekLines {
  package: string;
  added: number | null;
  removed: number | null;
  net: number | null;
}

export type WeeklyCodeLines =
  | {
      window: { from: string; to: string };
      /**
       * Unknown first (so the cap never hides one), then the largest net change; at most
       * CODE_LINES_PACKAGES_MAX.
       */
      packages: PackageWeekLines[];
      packagesTotal: number;
      /** Merges in the window. */
      merges: number;
      /** Merges whose changed files weren't counted: which packages they touched is unknown. */
      mergesUncounted: number;
      /** False when the window held more merges than one read returns: the sums are partial. */
      complete: boolean;
    }
  | { window: { from: string; to: string }; unreadable: string };

/** Sums the window's notes per package. Pure. */
export function weeklyCodeLines(
  notes: readonly Pick<ReleaseNote, "codeLines">[],
  window: { from: string; to: string },
  complete: boolean,
): WeeklyCodeLines {
  const sums = new Map<string, { added: number | null; removed: number | null }>();
  let mergesUncounted = 0;
  for (const note of notes) {
    if (!note.codeLines) {
      mergesUncounted += 1;
      continue;
    }
    for (const p of note.codeLines) {
      const s = sums.get(p.package) ?? { added: 0, removed: 0 };
      sums.set(p.package, {
        added: s.added === null || p.added === null ? null : s.added + p.added,
        removed: s.removed === null || p.removed === null ? null : s.removed + p.removed,
      });
    }
  }
  const packages = [...sums].map(([pkg, s]) => ({
    package: pkg,
    added: s.added,
    removed: s.removed,
    net: s.added === null || s.removed === null ? null : s.added - s.removed,
  }));
  packages.sort((a, b) => {
    if (a.net === null || b.net === null) return a.net === null ? (b.net === null ? 0 : -1) : 1;
    return Math.abs(b.net) - Math.abs(a.net) || a.package.localeCompare(b.package);
  });
  return {
    window,
    packages: packages.slice(0, CODE_LINES_PACKAGES_MAX),
    packagesTotal: packages.length,
    merges: notes.length,
    mergesUncounted,
    complete,
  };
}

/**
 * The architecture type's part of the weekly reviews: the week's net code lines in the prompt's
 * `context.codeLines`. A failed read says so there rather than stopping the review.
 */
export function architectureReviewKind(deps: {
  notes: Pick<ReleaseNoteStore, "listForProject"> | null;
  now: () => Date;
}): WeeklyReviewKind {
  return {
    async prepare({ project }) {
      const now = deps.now();
      const window = {
        from: new Date(now.getTime() - CODE_LINES_WINDOW_DAYS * DAY_MS).toISOString(),
        to: now.toISOString(),
      };
      let codeLines: WeeklyCodeLines;
      if (!deps.notes) {
        codeLines = { window, unreadable: "release notes aren't stored here" };
      } else {
        try {
          const notes = await deps.notes.listForProject(project.id, {
            since: window.from,
            until: window.to,
            limit: RELEASE_NOTE_LIST_MAX,
          });
          codeLines = weeklyCodeLines(notes, window, notes.length < RELEASE_NOTE_LIST_MAX);
        } catch (err) {
          const problem = err instanceof Error ? err.message : String(err);
          codeLines = { window, unreadable: problem.slice(0, READ_PROBLEM_MAX) };
        }
      }
      return { applicable: true, context: { codeLines } };
    },
  };
}
