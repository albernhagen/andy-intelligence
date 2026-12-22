import { z } from "zod";

/**
 * AI-1131: a ticket's `touches` are paths or path globs, because dispatch matches them against
 * other builds (`overlaps` in the domain package). Prose in the list ("apps/api/src/** (weekly
 * review hooks)") made a whole list unknown, so every Ready ticket waited on it.
 *
 * `TouchesInput` guards what a person or a tool writes (create, edit, apply): it strips a
 * trailing parenthetical note and refuses any entry that is still not a path, naming it.
 * `TouchesOutput` guards model output (refine, refine chat): it strips the note and drops what
 * is still not a path, so one stray entry never fails a whole run. The `ScopeList` schema on a
 * stored ticket stays as it is: older tickets keep what they hold.
 */
const TOUCH_ITEMS_MAX = 20;

/**
 * The safe path subset dispatch matches (ADR-0080): its limits, and the characters an entry may
 * hold. `isTouchPath` is the one check of it; dispatch-conflicts in the domain package uses it too.
 */
export const TOUCH_LIMITS = { chars: 300, segments: 32, stars: 8 } as const;
const TOUCH_ITEM_MAX = TOUCH_LIMITS.chars;
export const TOUCH_PATH_CHARS = /^[A-Za-z0-9._\-/@+~*]+$/;

/** "apps/api/src/** (weekly hooks)" → "apps/api/src/**": drops one trailing parenthetical. */
export function stripTouchNote(entry: string): string {
  return entry.replace(/\s+\([^()]*\)$/, "").trim();
}

/**
 * Whether an entry is prose rather than a path: after its note is stripped, it holds a character
 * no path holds (a space, a comma). Such an entry is skipped by dispatch, not matched.
 */
export function isTouchProse(entry: string): boolean {
  return !TOUCH_PATH_CHARS.test(stripTouchNote(entry));
}

/**
 * Whether an entry is in the safe path subset: path characters only, within the length, segment
 * and star limits, and no `.` or `..` segment. A leading `./` or `/` is ignored, as dispatch does.
 */
export function isTouchPath(entry: string): boolean {
  const path = entry.trim().replace(/^\.?\//, "");
  const segments = path.split("/");
  return (
    path.length > 0 &&
    path.length <= TOUCH_LIMITS.chars &&
    TOUCH_PATH_CHARS.test(path) &&
    !segments.some((s) => s === "." || s === "..") &&
    segments.length <= TOUCH_LIMITS.segments &&
    path.split("*").length - 1 <= TOUCH_LIMITS.stars
  );
}

/** The entries as paths: notes stripped, prose dropped, repeats dropped, order kept. */
export function cleanTouches(list: readonly string[]): string[] {
  return [...new Set(list.map(stripTouchNote).filter(isTouchPath))];
}

const Entries = z.array(z.string().trim().min(1).max(TOUCH_ITEM_MAX)).max(TOUCH_ITEMS_MAX);

export const TouchesInput = Entries.transform((list) => list.map(stripTouchNote)).superRefine(
  (list, ctx) => {
    list.forEach((entry, i) => {
      if (isTouchPath(entry)) return;
      ctx.addIssue({
        code: "custom",
        path: [i],
        message: `touches entry "${entry.slice(0, 80)}" is not a path or glob (letters, digits and . _ - / @ + ~ * only, no . or .. segment, at most ${TOUCH_LIMITS.segments} segments and ${TOUCH_LIMITS.stars} stars); put notes in the body`,
      });
    });
  },
);

export const TouchesOutput = Entries.transform(cleanTouches);
