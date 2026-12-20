import { ArrowUpToLine, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { QueryError } from "@/components/Status";

/**
 * The bar that floats over the board while Ideas are selected (AI-999): how many, the one
 * action (Move to Up next, which starts refine on each when auto-refine is on), and Clear.
 * Above the phone's bottom navigation; centred at the foot of the screen elsewhere.
 */
export function SelectionBar({
  count,
  moving,
  error,
  onMove,
  onClear,
}: {
  count: number;
  moving: boolean;
  error: Error | null;
  onMove: () => void;
  onClear: () => void;
}) {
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
        <Button size="sm" onClick={onMove} disabled={moving || count === 0}>
          <ArrowUpToLine className="size-4" aria-hidden />
          {moving ? "Moving…" : "Move to Up next"}
        </Button>
      </div>
      {error && <QueryError error={error} />}
    </div>
  );
}
