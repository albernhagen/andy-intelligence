import { useState, type FormEvent } from "react";
import { Size } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { useQuickAdd } from "@/lib/queries";
import { Segmented } from "@/components/ui/segmented";

/**
 * The board page's small parts around the lanes: size filter, loading shape, key hints and quick
 * add. Split from `BoardPage.tsx` (AI-1099).
 */

/**
 * The board's size filter (AI-640): Any, S, M or L. Every lane, count and chip shows only
 * tickets of the picked size; a ticket with no size yet is hidden while one is picked.
 */
export function SizeFilter({
  value,
  onChange,
}: {
  value: Size | null;
  onChange: (size: Size | null) => void;
}) {
  return (
    <Segmented
      label="Size"
      value={value}
      className="[&>button]:px-2 sm:[&>button]:h-8"
      options={[
        { value: null, label: "Any size" },
        ...Size.options.map((s) => ({ value: s, label: s })),
      ]}
      onChange={onChange}
    />
  );
}

/** The board's shape while it loads (design.md "Feedback components"): four lanes of cards. */
export function BoardSkeleton() {
  return (
    <div role="status" aria-label="Loading the board" className="flex gap-3">
      {[3, 2, 2, 1].map((cards, lane) => (
        <div
          key={lane}
          data-slot="lane-skeleton"
          className="flex w-64 shrink-0 flex-col gap-1.5 rounded-lg border border-border bg-muted p-2 xl:w-auto xl:flex-1 max-sm:w-full max-sm:[&:not(:first-child)]:hidden"
        >
          <Skeleton className="h-6 w-24 bg-foreground/10" />
          {Array.from({ length: cards }, (_, i) => (
            <Skeleton key={i} className="h-16 rounded-lg bg-raised" />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * The keys that work on the board (design.md "Keyboard"): `j`/`k` and Enter from the shortcut
 * layer, Space and the arrows from the drag sensor. Only keys that exist are listed.
 */
export function KeyHints() {
  return (
    <p
      aria-label="Board keys"
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-border pt-2 text-xs text-muted-foreground"
    >
      <Kbd>J</Kbd>
      <Kbd>K</Kbd> card ·<Kbd>↵</Kbd> open ·<Kbd>Space</Kbd> pick up, arrows move,
      <Kbd>Space</Kbd> drop ·<Kbd>Esc</Kbd> cancel
    </p>
  );
}

/** Type a title, press Enter: the ticket lands in Ideas; nothing runs until it moves to Up next. */
export function QuickAdd({ projectId }: { projectId: string }) {
  const add = useQuickAdd(projectId);
  const [title, setTitle] = useState("");

  function submit(e: FormEvent) {
    e.preventDefault();
    const t = title.trim();
    if (!t || add.isPending) return;
    // eslint-disable-next-line no-restricted-syntax -- an Enter-to-add field with no button: the field is disabled while adding and the error shows under it
    add.mutate(t, { onSuccess: () => setTitle("") });
  }

  return (
    <form onSubmit={submit} className="space-y-1">
      <Input
        aria-label="Add a ticket"
        placeholder="Add a ticket"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        disabled={add.isPending}
        className="h-11 text-base sm:h-8 sm:text-sm"
      />
      {add.error && <QueryError error={add.error} />}
    </form>
  );
}
