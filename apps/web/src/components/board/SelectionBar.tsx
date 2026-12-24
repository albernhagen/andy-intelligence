import { ArrowUpToLine, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { ActionButton, type ButtonMutation } from "@/components/ui/action-button";

/**
 * The bar that floats over the board while Ideas are selected (AI-999): how many, the one
 * action (Move to Up next, which starts refine on each when auto-refine is on), and Clear.
 * Above the phone's bottom navigation; centred at the foot of the screen elsewhere.
 */
export function SelectionBar<TData>({
  selected,
  move,
  onMoved,
  onClear,
}: {
  selected: string[];
  /** Moves the selected ideas; its button shows pending and the error (AI-1128). */
  move: ButtonMutation<TData, string[]>;
  onMoved: (result: TData) => void;
  onClear: () => void;
}) {
  const count = selected.length;
  return (
    <div
      role="toolbar"
      aria-label="Selected ideas"
      data-selection-bar
      className="fixed inset-x-3 z-20 mx-auto flex max-w-md flex-col gap-1 rounded-xl border border-border bg-raised p-2 shadow-lg max-sm:bottom-[calc(env(safe-area-inset-bottom)+4rem)] sm:bottom-6"
    >
      <div className="flex items-center gap-2">
        <span className="pl-2 text-sm font-medium tabular-nums" aria-live="polite">
          {count} selected
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={onClear}
          aria-keyshortcuts="Escape"
        >
          <X className="size-4" aria-hidden />
          Clear <Kbd className="max-sm:hidden">Esc</Kbd>
        </Button>
        <ActionButton
          size="sm"
          mutation={move}
          variables={selected}
          disabled={count === 0}
          pending="Moving…"
          done={false}
          onDone={onMoved}
        >
          <ArrowUpToLine className="size-4" aria-hidden />
          Move to Up next
        </ActionButton>
      </div>
    </div>
  );
}
