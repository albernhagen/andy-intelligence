import { useEffect, useRef, useState } from "react";
import type { BoardTicket } from "@andy/contracts";
import { toast } from "@/components/ui/toast";
import { batchResultText } from "@/lib/idea-selection";
import { isIdea, loadKept, nextAfter, saveKept } from "@/lib/ideas-review";
import { IDEA_BATCH_MAX, useIdeaStageWrites, useSetUpNextMany } from "@/lib/idea-queries";
import { isTyping } from "@/lib/shortcuts";

type UpNextSkip = { ticketId: string; key: string | null; reason: string };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const withIds = (set: ReadonlySet<string>, ids: readonly string[], on: boolean) => {
  const next = new Set(set);
  for (const id of ids) {
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
};

/**
 * A row decided just now leaves; the id set here gets focus after the next render, so the row
 * after it is ready for the next key and `j` isn't needed.
 */
function useFocusAfterRender() {
  const next = useRef<string | null>(null);
  useEffect(() => {
    const id = next.current;
    if (!id) return;
    next.current = null;
    document.querySelector<HTMLElement>(`[data-idea-row="${CSS.escape(id)}"]`)?.focus();
  });
  return next;
}

/** A whole milestone can hold more than one up-next call takes: send it in parts, in order. */
export async function inParts(
  ids: readonly string[],
  send: (part: string[]) => Promise<{ moved: { id: string }[]; skipped: UpNextSkip[] }>,
) {
  const result = {
    moved: [] as string[],
    skipped: [] as UpNextSkip[],
    /** The part that failed and every part after it, unsent: none of these moved. */
    failed: [] as string[],
    error: null as string | null,
  };
  for (let i = 0; i < ids.length; i += IDEA_BATCH_MAX) {
    try {
      const part = await send(ids.slice(i, i + IDEA_BATCH_MAX));
      result.moved.push(...part.moved.map((m) => m.id));
      result.skipped.push(...part.skipped);
    } catch (error) {
      result.failed = ids.slice(i);
      result.error = String(error);
      break;
    }
  }
  return result;
}

/** Picking rows: one, a milestone's or epic's ideas at once (its tick), or dropping some. */
function pickOps(setPicked: (update: (p: string[]) => string[]) => void) {
  const unpick = (ids: readonly string[]) => setPicked((p) => p.filter((id) => !ids.includes(id)));
  return {
    unpick,
    toggle: (id: string) =>
      setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])),
    pickMany: (ids: readonly string[], on: boolean) =>
      on ? setPicked((p) => [...p, ...ids.filter((id) => !p.includes(id))]) : unpick(ids),
  };
}

/**
 * Ideas just decided, hidden before the board's refetch. An id stays hidden until the board shows
 * it left Ideas, then drops out, so a ticket that comes back later (another tab, MCP, the ticket
 * panel) shows again. `hide(ids, false)` shows them again (Undo, a failed write).
 */
function useHiddenIdeas(tickets: readonly BoardTicket[]) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const ideas = new Set(tickets.filter(isIdea).map((t) => t.id));
    setHidden((h) => {
      const still = [...h].filter((id) => ideas.has(id));
      return still.length === h.size ? h : new Set(still);
    });
  }, [tickets]);
  const hide = (ids: readonly string[], on: boolean) => setHidden((h) => withIds(h, ids, on));
  return [hidden, hide] as const;
}

/** "AI-3" for one idea, "4 ideas" for several, in a message. */
function namedIdeas(tickets: readonly BoardTicket[], ids: readonly string[]): string {
  if (ids.length !== 1) return plural(ids.length, "idea");
  return tickets.find((t) => t.id === ids[0])?.key ?? "An idea";
}

/**
 * Board → Ideas' decisions (AI-1081): Up next, Keep and Drop on one idea or the picked ones, each
 * with Undo. A decided row hides at once (before the board's refetch) and focus moves to the row
 * after it. Kept ids live in this browser (`loadKept`). `setOrder` is called while rendering, with
 * the rows on screen, so focus knows where to go next.
 */
export function useIdeaDecisions(projectId: string, tickets: readonly BoardTicket[]) {
  const upNext = useSetUpNextMany(projectId);
  const writes = useIdeaStageWrites(projectId);
  const [kept, setKept] = useState(() => loadKept(projectId));
  const [hidden, hide] = useHiddenIdeas(tickets);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const order = useRef<string[]>([]);
  const focusNext = useFocusAfterRender();

  const named = (ids: readonly string[]) => namedIdeas(tickets, ids);
  const { unpick } = pickOps(setPicked);
  const saveKeptIds = (next: Set<string>) => {
    setKept(next);
    saveKept(projectId, next, new Set(tickets.filter(isIdea).map((t) => t.id)));
  };
  const leave = (ids: readonly string[]) => {
    focusNext.current = nextAfter(order.current, ids);
    hide(ids, true);
    unpick(ids);
  };
  const undoFailed = (failed: readonly string[]) => {
    if (failed.length > 0) throw new Error(`Couldn't move ${named(failed)} back to Ideas`);
  };

  async function toUpNext(ids: readonly string[]) {
    if (ids.length === 0 || busy) return;
    setBusy(true);
    leave(ids);
    // eslint-disable-next-line no-restricted-syntax -- a keyboard and drag decision in batches of 20: the cards leave at once and a toast gives the result, Undo and any failure
    const result = await inParts(ids, (part) => upNext.mutateAsync(part));
    hide([...result.skipped.map((x) => x.ticketId), ...result.failed], false);
    setBusy(false);
    const moved = result.moved;
    const undo = async () => {
      const failed = await writes.leaveUpNext(moved);
      hide(moved, false);
      undoFailed(failed);
    };
    if (moved.length > 0 || result.failed.length === 0)
      toast({ ...batchResultText(moved.length, result.skipped), ...(moved.length && { undo }) });
    if (result.failed.length > 0)
      toast({
        title: `Couldn't move ${named(result.failed)} to Up next`,
        description: result.error ?? undefined,
        tone: "destructive",
      });
  }

  async function drop(ids: readonly string[]) {
    if (ids.length === 0 || busy) return;
    setBusy(true);
    leave(ids);
    const failed = await writes.drop(ids);
    hide(failed, false);
    setBusy(false);
    const dropped = ids.filter((id) => !failed.includes(id));
    if (failed.length > 0) toast({ title: `Couldn't drop ${named(failed)}`, tone: "destructive" });
    if (dropped.length === 0) return;
    toast({
      title: `Dropped ${named(dropped)}`,
      description: "Cancelled. Undo moves it back to Ideas.",
      undo: async () => {
        const notBack = await writes.restore(dropped);
        hide(
          dropped.filter((id) => !notBack.includes(id)),
          false,
        );
        undoFailed(notBack);
      },
    });
  }

  /** Keep (`on`) or Review again; a kept row leaves the to-review list unless kept rows show. */
  function keep(ids: readonly string[], on = true, keptShown = false) {
    if (ids.length === 0) return;
    if (on && !keptShown) focusNext.current = nextAfter(order.current, ids);
    unpick(ids);
    saveKeptIds(withIds(kept, ids, on));
    if (on)
      toast({
        title: `Kept ${named(ids)} in Ideas`,
        undo: () => saveKeptIds(withIds(loadKept(projectId), ids, false)),
      });
  }

  return {
    kept,
    hidden,
    picked,
    busy,
    toUpNext,
    drop,
    keep,
    ...pickOps(setPicked),
    clearPicks: () => setPicked([]),
    reviewAgain: () => saveKeptIds(new Set()),
    setOrder: (ids: string[]) => {
      order.current = ids;
    },
  };
}

type IdeaKeyActions = {
  selected: readonly string[];
  toUpNext: (ids: readonly string[]) => Promise<void>;
  drop: (ids: readonly string[]) => Promise<void>;
  keep: (ids: readonly string[]) => void;
  toggle: (id: string) => void;
  clearPicks: () => void;
};

/** `u`, `d`, `s` act on the focused row; `x` picks it. */
const KEY_ACTIONS: Record<string, (a: IdeaKeyActions, targets: string[], row?: string) => void> = {
  u: (a, targets) => void a.toUpNext(targets),
  d: (a, targets) => void a.drop(targets),
  s: (a, targets) => a.keep(targets),
  x: (a, _targets, row) => row && a.toggle(row),
};

/** Where focus is: on a row (its id), elsewhere in the list or selection bar, or outside both. */
function focusAt(): { row?: string | undefined; inIdeas: boolean } {
  const el = document.activeElement as HTMLElement | null;
  return {
    row: el?.closest<HTMLElement>("[data-idea-row]")?.dataset.ideaRow,
    inIdeas: Boolean(el?.closest("[data-ideas-list], [data-ideas-bar]")),
  };
}

/**
 * The Ideas view's keys (AI-1081): only with focus in the list or the selection bar, never while
 * typing or with a dialog or the ticket panel open.
 */
export function useIdeaKeys(actions: IdeaKeyActions) {
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (document.querySelector("[role='dialog']")) return;
      const a = latest.current;
      if (e.key === "Escape" && a.selected.length > 0) {
        e.preventDefault();
        a.clearPicks();
        return;
      }
      const act = KEY_ACTIONS[e.key.toLowerCase()];
      if (!act) return;
      // A stray key with focus outside the list and bar (a link, the page) writes nothing.
      const { row, inIdeas } = focusAt();
      if (!inIdeas) return;
      // Keys act on the focused row only; picked rows move together from the bar's buttons, so
      // one key never writes to rows Andy can't see.
      const targets = row ? [row] : [];
      e.preventDefault();
      act(a, targets, row);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
