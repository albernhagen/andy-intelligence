import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { DoAllCluster } from "@andy/contracts";
import { doAllLabel, type NeedsYouDecision, type NeedsYouDecisions } from "@andy/domain";
import { scrollIntoViewGently } from "@/lib/motion";
import { cn } from "@/lib/utils";

/** A group section's element id in the inbox list, where a decision's Open jumps (AI-923). */
export const groupSectionId = (group: NeedsYouDecision["group"]) => `needs-you-${group}`;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What a decision reaches: its projects, and the tickets waiting behind it. */
function reach(d: NeedsYouDecision): string {
  const parts: string[] = [];
  if (d.projects > 1) parts.push(`in ${plural(d.projects, "project", "projects")}`);
  if (d.unblocks > 0)
    parts.push(
      `unblocks ${plural(d.unblocks, "ticket", "tickets")}` +
        (d.unblocksProjects > 1 ? ` in ${d.unblocksProjects} projects` : ""),
    );
  return parts.join(" · ");
}

/** A decision's `href` as the router takes it: the path, and its `#section` when it has one. */
const pathOf = (href: string) => href.split("#")[0] ?? href;
const hashOf = (href: string) => {
  const hash = href.split("#")[1];
  return hash ? { hash } : {};
};

const SMALL_BUTTON =
  "rounded-md border border-border bg-background px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-muted max-sm:min-h-11 max-sm:px-3";

/**
 * The top of the inbox (AI-1051): what Andy decides, ranked by the tickets each unblocks, then the
 * oldest flag (`needsYouDecisions`). A routine cluster across projects is one decision; a row that
 * needs his judgement is its own. At most 10, plus a line counting the rest; one that stops all
 * work always shows. A decision backed by a Do all group has Take recommended (AI-925: its
 * dialog lists the rows first and logs each with Undo); so do open questions with a recommended
 * answer (AI-1053), one decision across tickets. Open lists its rows, each picking its row
 * in the list; a cluster the list doesn't show row by row jumps to its group instead (`linked`
 * false, on a phone: no jump). Nothing waiting: nothing shown.
 */
export function InboxDecisions({
  decisions,
  linked = true,
  onApply,
  onPick,
}: {
  decisions: NeedsYouDecisions;
  linked?: boolean;
  onApply?: ((cluster: DoAllCluster) => void) | undefined;
  onPick: (rowId: string) => void;
}) {
  if (decisions.shown.length === 0) return null;
  return (
    <section aria-label="Decisions" className="space-y-1 rounded-md border border-border px-3 py-2">
      {/* Not a heading: the inbox's one heading is its "Needs you" count. */}
      <p className="heading-group">Decisions</p>
      <ol className="space-y-1">
        {decisions.shown.map((d) => (
          <Decision key={d.id} decision={d} linked={linked} onApply={onApply} onPick={onPick} />
        ))}
      </ol>
      {decisions.more > 0 && (
        <p className="text-xs text-muted-foreground">
          {plural(decisions.more, "more decision", "more decisions")} in the list below.
        </p>
      )}
    </section>
  );
}

function Decision({
  decision: d,
  linked,
  onApply,
  onPick,
}: {
  decision: NeedsYouDecision;
  linked: boolean;
  onApply?: ((cluster: DoAllCluster) => void) | undefined;
  onPick: (rowId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const meta = reach(d);
  const name = d.label ? `${d.label}: ${d.text}` : d.text;
  const jump = () => {
    const section = document.getElementById(groupSectionId(d.group));
    if (section) scrollIntoViewGently(section, { block: "start" });
  };
  const canOpen = d.rows.length > 0 || linked;
  const { doAll } = d;
  return (
    <li className="text-sm">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 -translate-y-0.5 rounded-full",
            d.halting ? "bg-destructive" : "bg-attention",
          )}
        />
        {d.label && (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">{d.label}</span>
        )}
        <span className="min-w-0 flex-1 truncate">{d.text}</span>
        {d.halting && <span className="text-xs text-destructive">Blocking all work</span>}
        {meta && <span className="text-xs text-muted-foreground tabular-nums">{meta}</span>}
        <span className="flex gap-1.5">
          {onApply && doAll && (
            <button
              type="button"
              aria-label={`Take recommended: ${doAllLabel(doAll)} for ${d.text}`}
              className={SMALL_BUTTON}
              onClick={() => onApply(doAll)}
            >
              Take recommended
            </button>
          )}
          {/* AI-1331: a row decided on its own page (a doc edit, a plan change) opens it. */}
          {d.href ? (
            <Link
              to={pathOf(d.href)}
              {...hashOf(d.href)}
              aria-label={`Open ${name}`}
              className={SMALL_BUTTON}
            >
              Open
            </Link>
          ) : (
            canOpen && (
              <button
                type="button"
                aria-label={`Open ${name}`}
                aria-expanded={d.rows.length > 0 ? open : undefined}
                className={SMALL_BUTTON}
                onClick={() => (d.rows.length > 0 ? setOpen((o) => !o) : jump())}
              >
                Open
              </button>
            )
          )}
        </span>
      </div>
      {open && (
        <ul aria-label={`Rows of ${name}`} className="mt-1 space-y-0.5 border-l border-border pl-3">
          {d.rows.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className="w-full truncate rounded-md px-1 py-0.5 text-left text-xs hover:bg-muted max-sm:min-h-11"
                onClick={() => onPick(r.id)}
              >
                <span className="font-mono text-muted-foreground">{r.label}</span> {r.title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
