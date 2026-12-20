/**
 * Picking several Ideas on the board to move to Up next at once (AI-999). The selection is a
 * list of ticket ids in the order picked: that is the order they enter Up next. Pure, so the
 * board's click, Shift-click and `x` rules are tested without a DOM.
 */

/** Adds the id at the end, or removes it. */
export function toggleId(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
}

/**
 * Shift-click: every card from the last one picked (`anchor`) to `id`, in board order, joins the
 * selection. With no anchor on the board, it picks `id` alone.
 */
export function selectRange(
  selected: readonly string[],
  ordered: readonly string[],
  anchor: string | null,
  id: string,
): string[] {
  const from = anchor ? ordered.indexOf(anchor) : -1;
  const to = ordered.indexOf(id);
  if (to === -1) return [...selected];
  if (from === -1) return selected.includes(id) ? [...selected] : [...selected, id];
  const [lo, hi] = from <= to ? [from, to] : [to, from];
  const range = ordered.slice(lo, hi + 1);
  // Walk from the anchor toward the click, so the picked order follows the gesture.
  if (from > to) range.reverse();
  return [...selected, ...range.filter((r) => !selected.includes(r))];
}

/** The picked ids still selectable (a card moved elsewhere drops out), in picked order. */
export function stillSelectable(
  selected: readonly string[],
  selectable: ReadonlySet<string>,
): string[] {
  return selected.filter((id) => selectable.has(id));
}

/** Every selectable id joins, after the ones already picked. */
export function selectAll(selected: readonly string[], ordered: readonly string[]): string[] {
  return [...selected, ...ordered.filter((id) => !selected.includes(id))];
}

type Skip = { key: string | null; ticketId: string; reason: string };

const SKIP_WORDS: Record<string, string> = {
  already_up_next: "already in Up next",
  not_in_backlog: "no longer in Backlog",
  not_found: "not found",
  changed: "changed meanwhile, try again",
};

/** The toast after a move: what moved, then each skip and why, in plain words. */
export function batchResultText(
  moved: number,
  skipped: readonly Skip[],
): { title: string; description?: string } {
  const title =
    moved === 0
      ? "Nothing moved to Up next"
      : `Moved ${moved} ${moved === 1 ? "idea" : "ideas"} to Up next`;
  if (skipped.length === 0) return { title };
  const description = skipped
    .map((s) => `${s.key ?? "A ticket"}: ${SKIP_WORDS[s.reason] ?? s.reason}`)
    .join("; ");
  return { title, description };
}
