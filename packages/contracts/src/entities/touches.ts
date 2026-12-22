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
const TOUCH_ITEM_MAX = 300;
const TOUCH_ITEMS_MAX = 20;

/** The characters a path or glob entry may hold; the same set dispatch matches. */
export const TOUCH_PATH_CHARS = /^[A-Za-z0-9._\-/@+~*]+$/;

/** "apps/api/src/** (weekly hooks)" → "apps/api/src/**": drops one trailing parenthetical. */
export function stripTouchNote(entry: string): string {
  return entry.replace(/\s+\([^()]*\)$/, "").trim();
}

/** Whether an entry (after `stripTouchNote`) looks like a path or glob rather than prose. */
export function isTouchPath(entry: string): boolean {
  return entry.length > 0 && entry.length <= TOUCH_ITEM_MAX && TOUCH_PATH_CHARS.test(entry);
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
        message: `touches entry "${entry.slice(0, 80)}" is not a path or glob (letters, digits and . _ - / @ + ~ * only); put notes in the body`,
      });
    });
  },
);

export const TouchesOutput = Entries.transform(cleanTouches);
