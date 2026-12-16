import type { NeedsYouSummary, NeedsYouSummaryLine } from "@andy/domain";
import { scrollIntoViewGently } from "@/lib/motion";

/** A group section's element id in the inbox list, where a summary line jumps (AI-923). */
export const groupSectionId = (group: NeedsYouSummaryLine["group"]) => `needs-you-${group}`;

/**
 * The inbox's summary (AI-923): what needs Andy's judgement and what is routine, one line each,
 * every part a link to its group in the list. The daily email and MCP `list_needs_me` open with
 * the same summary (`summaryIn`). Nothing waiting: nothing shown. `linked` false (the phone
 * queue, which has no group sections to jump to): the parts are plain text.
 */
export function InboxSummary({
  summary,
  linked = true,
}: {
  summary: NeedsYouSummary;
  linked?: boolean;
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
