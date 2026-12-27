import { useState } from "react";
import type { PendingSectionChange, SectionView } from "@andy/contracts";
import { lineDiff } from "@andy/domain";
import { Markdown } from "@/components/Markdown";
import { FoldableText } from "@/components/ReadingLayout";
import { Button } from "@/components/ui/button";
import { DOC_COPY } from "@/lib/product-pages";

const MARK = { same: " ", added: "+", removed: "-" } as const;
const TINT = {
  same: "",
  added: "bg-success/20 text-success",
  removed: "bg-destructive/20 text-destructive",
} as const;
const SAID = { same: "", added: "Added: ", removed: "Removed: " } as const;

/**
 * AI-1289: a pending section change as a line diff against the section's current text. Each line
 * carries a `+` or `-` mark (and a spoken "Added" or "Removed") as well as its tint, so colour
 * never carries the meaning alone. The text is untrusted repo and agent content: shown as plain
 * text, never rendered.
 */
function SectionDiff({
  title,
  current,
  next,
}: {
  title: string;
  current: string | null;
  next: string;
}) {
  const lines = lineDiff(current, next);
  if (!lines.some((l) => l.kind !== "same")) {
    return <p className="text-sm text-muted-foreground">Same as the current text.</p>;
  }
  return (
    <pre
      aria-label={`${title} changes`}
      className="max-h-[32rem] overflow-auto rounded-md border border-border font-mono text-xs leading-5"
    >
      {lines.map((l, i) => (
        <div key={i} className={`whitespace-pre-wrap px-2 ${TINT[l.kind]}`}>
          <span aria-hidden="true" className="select-none pr-2">
            {MARK[l.kind]}
          </span>
          <span className="sr-only">{SAID[l.kind]}</span>
          {l.text || " "}
        </div>
      ))}
    </pre>
  );
}

/**
 * AI-1289: a pending change as a line diff against the section's current text, with a review
 * fix's reason on top and an out-of-date note when the section changed since it was saved; the
 * full new text is one press away.
 */
export function PendingChange({
  section: s,
  pending,
  foldId,
}: {
  section: SectionView;
  pending: PendingSectionChange;
  foldId: string;
}) {
  const [full, setFull] = useState(false);
  return (
    <div className="space-y-2">
      {pending.reason && (
        <p className="text-sm">
          <span className="font-medium">{DOC_COPY.reasonLabel}</span> {pending.reason}
        </p>
      )}
      {s.pendingStale && <p className="text-sm text-attention">{DOC_COPY.staleNote}</p>}
      {full ? (
        <FoldableText id={foldId}>
          <Markdown>{pending.markdown}</Markdown>
        </FoldableText>
      ) : (
        <SectionDiff
          title={s.title}
          current={s.state === "missing" ? null : s.markdown}
          next={pending.markdown}
        />
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-11 sm:h-8"
        aria-pressed={full}
        onClick={() => setFull((f) => !f)}
      >
        {full ? DOC_COPY.showChanges : DOC_COPY.showFull}
      </Button>
    </div>
  );
}
