import type { DoAllCluster } from "@andy/contracts";
import {
  DO_ALL_LABELS,
  hasDoAll,
  type NeedsYouSummary,
  type NeedsYouSummaryLine,
} from "@andy/domain";
import { scrollIntoViewGently } from "@/lib/motion";

/** A group section's element id in the inbox list, where a summary line jumps (AI-923). */
export const groupSectionId = (group: NeedsYouSummaryLine["group"]) => `needs-you-${group}`;

/**
 * The inbox's summary (AI-923): what needs Andy's judgement and what is routine, one line each,
 * every part a link to its group in the list. The daily email and MCP `list_needs_me` open with
 * the same summary (`summaryIn`). Nothing waiting: nothing shown. `linked` false (the phone
 * queue, which has no group sections to jump to): the parts are plain text. With `onDoAll`, a
 * routine cluster one action settles gets a Do all button (AI-925) that opens its row list.
 */
export function InboxSummary({
  summary,
  linked = true,
  onDoAll,
}: {
  summary: NeedsYouSummary;
  linked?: boolean;
  onDoAll?: (cluster: DoAllCluster) => void;
}) {
  if (summary.judgement + summary.routine === 0) return null;
  const part = (kind: NeedsYouSummaryLine["kind"], title: string, n: number) => {
    const lines = summary.lines.filter((l) => l.kind === kind);
    if (lines.length === 0) return null;
    return (
      <p className="text-sm">
        <span className="font-medium">
          {title} <span className="tabular-nums">{n}</span>
        </span>
        {lines.map((l) => (
          <span key={l.id}>
            {" · "}
            {!linked ? (
              <span className="text-muted-foreground">{l.text}</span>
            ) : (
              <a
                href={`#${groupSectionId(l.group)}`}
                className="text-muted-foreground hover:text-foreground hover:underline"
                onClick={(e) => {
                  // The list scrolls on its own; the address bar keeps the inbox's own path.
                  e.preventDefault();
                  const section = document.getElementById(groupSectionId(l.group));
                  if (section) scrollIntoViewGently(section, { block: "start" });
                }}
              >
                {l.text}
              </a>
            )}
            {onDoAll && l.kind === "routine" && hasDoAll(l.id) && (
              <DoAllButton cluster={l.id} text={l.text} onDoAll={onDoAll} />
            )}
          </span>
        ))}
      </p>
    );
  };
  return (
    <section aria-label="Summary" className="space-y-1 rounded-md border border-border px-3 py-2">
      {part("judgement", "Needs your judgement", summary.judgement)}
      {part("routine", "Routine", summary.routine)}
    </section>
  );
}

function DoAllButton({
  cluster,
  text,
  onDoAll,
}: {
  cluster: DoAllCluster;
  text: string;
  onDoAll: (cluster: DoAllCluster) => void;
}) {
  return (
    <button
      type="button"
      aria-label={`Do all: ${DO_ALL_LABELS[cluster]} for ${text}`}
      className="ml-1.5 rounded-md border border-border bg-background px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-muted max-sm:min-h-11 max-sm:px-3"
      onClick={() => onDoAll(cluster)}
    >
      Do all
    </button>
  );
}
