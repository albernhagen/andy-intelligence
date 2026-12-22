import { useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { isTyping } from "@/lib/shortcuts";
import {
  batchResultText,
  selectAll,
  selectRange,
  stillSelectable,
  toggleId,
} from "@/lib/idea-selection";
import { useSetUpNextMany } from "@/lib/idea-queries";
import type { CardSelect } from "./BoardCard";
import { SelectionBar } from "./SelectionBar";

/**
 * Selecting Ideas on the board to move to Up next together (AI-999). `selectable` holds the
 * Ideas the filters show; a picked card that leaves Ideas (moved, or filtered away) drops out.
 * `x` picks the focused Ideas card and Esc clears, unless a dialog or the ticket panel is open.
 */
export function useIdeaSelection(projectId: string, selectable: readonly string[]) {
  const [picked, setPicked] = useState<string[]>([]);
  // Select pressed with nothing picked yet: taps pick (phones have no hover for the checkbox).
  const [selecting, setSelecting] = useState(false);
  const anchor = useRef<string | null>(null);
  // Board order of the Ideas cards on screen, for Shift-click ranges; set on each render.
  const shownOrder = useRef<string[]>([]);
  const move = useSetUpNextMany(projectId);

  const selectableSet = new Set(selectable);
  const selected = stillSelectable(picked, selectableSet);
  const active = selecting || selected.length > 0;

  const clear = () => {
    setPicked([]);
    setSelecting(false);
    anchor.current = null;
    move.reset();
  };
  const toggle = (id: string, range: boolean) => {
    setPicked((p) => {
      const now = stillSelectable(p, selectableSet);
      return range ? selectRange(now, shownOrder.current, anchor.current, id) : toggleId(now, id);
    });
    anchor.current = id;
  };

  // The latest toggle and clear, for the one document listener.
  const latest = useRef({ toggle, clear, active, selectableSet });
  latest.current = { toggle, clear, active, selectableSet };
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      // A dialog or the ticket panel owns Esc and the keys while open.
      if (document.querySelector("[role='dialog']")) return;
      const l = latest.current;
      if (e.key === "Escape" && l.active) {
        e.preventDefault();
        l.clear();
        return;
      }
      if (e.key.toLowerCase() !== "x") return;
      const card = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
        "[data-ticket-id]",
      );
      const id = card?.dataset.ticketId;
      if (!id || !l.selectableSet.has(id)) return;
      e.preventDefault();
      l.toggle(id, e.shiftKey);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  async function moveSelected() {
    const result = await move.mutateAsync(selected);
    toast(batchResultText(result.moved.length, result.skipped));
    clear();
  }

  return {
    /** The card's select part, for Ideas cards only. */
    selectFor: (id: string): CardSelect | undefined =>
      selectableSet.has(id)
        ? { selected: selected.includes(id), active, onToggle: (range) => toggle(id, range) }
        : undefined,
    /** Called while rendering the Ideas cards, in the order shown. */
    setShownOrder: (ids: string[]) => {
      shownOrder.current = ids;
    },
    zoneAction:
      selectable.length === 0 ? undefined : !active ? (
        <ZoneButton onClick={() => setSelecting(true)}>Select</ZoneButton>
      ) : selected.length < selectable.length ? (
        <ZoneButton onClick={() => setPicked((p) => selectAll(p, selectable))}>
          Select all
        </ZoneButton>
      ) : undefined,
    bar: active ? (
      <SelectionBar
        count={selected.length}
        moving={move.isPending}
        error={move.error}
        onMove={() => void moveSelected().catch(() => undefined)}
        onClear={clear}
      />
    ) : null,
  };
}

function ZoneButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded px-1.5 text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11"
    >
      {children}
    </button>
  );
}
