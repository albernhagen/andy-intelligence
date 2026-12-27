import { useMemo, useState } from "react";
import type { SectionView } from "@andy/contracts";
import { diffCounts, lineDiff } from "@andy/domain";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { DOC_COPY } from "@/lib/product-pages";

/**
 * A section's pending change, shown for review (AI-1289): why it was proposed (a weekly-review
 * fix's finding title, plain text), an out-of-date warning when the default branch moved on since
 * it was written, and what it changes as a line diff against the section's current text. The
 * full new text is one press away. Changes saved before AI-1289 have no recorded base, so they
 * open on the full text, diffed against the current text when asked.
 */
export function PendingSectionChange({
  section: s,
  fold,
}: {
  section: SectionView & { pending: NonNullable<SectionView["pending"]> };
  /** Wraps the full text the way the page folds long sections. */
  fold: (children: React.ReactNode) => React.ReactNode;
}) {
  const change = s.pending;
  // The diff is against what the default branch holds now: what sending would replace.
  const lines = useMemo(() => lineDiff(s.markdown, change.markdown), [s.markdown, change.markdown]);
  const { added, removed } = diffCounts(lines);
  // A cut read would show false removals at its end, so only the full text shows then.
  const canDiff = !s.truncated;
  const [chosen, setView] = useState<"changes" | "full">(
    change.base === undefined ? "full" : "changes",
  );
  const view = canDiff ? chosen : "full";
  return (
    <div className="space-y-2">
      {change.source === "review" && change.reason && (
        <p className="text-sm">
          <span className="font-medium">{DOC_COPY.fixWhy}</span> {change.reason}
        </p>
      )}
      {s.pendingStale && (
        <p role="note" className="rounded-md border border-attention/40 px-3 py-2 text-sm">
          {DOC_COPY.pendingStale}
        </p>
      )}
      {canDiff && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{DOC_COPY.diffCounts(added, removed)}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-11 px-2 sm:h-8"
            aria-pressed={view === "full"}
            onClick={() => setView(view === "changes" ? "full" : "changes")}
          >
            {view === "changes" ? DOC_COPY.showFull : DOC_COPY.showChanges}
          </Button>
        </div>
      )}
      {view === "changes" ? (
        <DiffLines lines={lines} title={s.title} />
      ) : (
        fold(<Markdown>{change.markdown}</Markdown>)
      )}
    </div>
  );
}

const MARK = { add: "+", del: "−", same: " " } as const;
const LINE_CLASS = {
  add: "bg-success/15",
  del: "bg-destructive/10 line-through decoration-destructive/60",
  same: "text-muted-foreground",
} as const;
const LINE_LABEL = { add: "Added", del: "Removed", same: "Unchanged" } as const;

/** The diff as lines: removed struck through, added highlighted, each with a +/− mark. */
function DiffLines({ lines, title }: { lines: ReturnType<typeof lineDiff>; title: string }) {
  if (lines.every((l) => l.kind === "same"))
    return <p className="text-sm text-muted-foreground">{DOC_COPY.noTextChange}</p>;
  return (
    <ol
      aria-label={DOC_COPY.diffLabel(title)}
      className="max-h-[32rem] overflow-auto rounded-md border border-border font-mono text-xs"
    >
      {lines.map((l, i) => (
        <li
          // Lines repeat, so their place is the key; the list is rebuilt whole on each change.
          key={i}
          className={`flex gap-2 whitespace-pre-wrap break-words px-2 py-0.5 ${LINE_CLASS[l.kind]}`}
        >
          <span aria-label={LINE_LABEL[l.kind]} className="w-3 shrink-0 select-none">
            {MARK[l.kind]}
          </span>
          <span className="min-w-0">{l.text || " "}</span>
        </li>
      ))}
    </ol>
  );
}
