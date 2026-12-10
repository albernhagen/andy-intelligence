import { useCallback, useId, useState, type ReactNode } from "react";
import type { TicketType } from "@andy/contracts";
import { ChevronRight } from "lucide-react";
import { InlineMarkdown } from "@/components/Markdown";
import { TicketKey } from "@/components/TicketKey";
import { TypeMarker } from "@/components/TicketMarkers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { firstSentence } from "@/lib/tickets";

/**
 * Many tickets at once as scannable rows (AI-636): number, title, type, size, a one-line preview
 * and badges on one row; the rest (body, acceptance criteria, touches, questions) opens per row.
 * Above the list, the totals (how many, by size and type) and Open all / Close all. The epic
 * breakdown, the milestone interview's proposal, an epic's tickets and a milestone's epics use it
 * (AI-637). Text is untrusted agent output: safe markdown only (`InlineMarkdown`).
 */

export type TicketSize = "S" | "M" | "L";

export interface TicketRow {
  /** Stable id: the React key and the open state's key. */
  id: string;
  /** The row's number as the page names it ("4."), or none. */
  number?: number;
  title: string;
  type: TicketType | null;
  size: TicketSize | null;
  /** The body the preview line is cut from (its first sentence). */
  body?: string;
  /** Badges after the title (question counts, stage). */
  badges?: ReactNode;
  /** What the row waits on, shown under the preview: "Blocked by 1, 3". */
  blockedBy?: string;
  /**
   * An existing ticket: the title links to it (`KEY: title`). A linked row doesn't open (a link
   * can't sit in the row's button): its preview line and badges carry the detail.
   */
  link?: { projectId: string; ticketKey: string };
  /** Shown when the row opens. No details: the row doesn't open. */
  details?: ReactNode;
  /** Marks the row as needing Andy (an open required question). */
  attention?: boolean;
}

/** Which rows are open: rows start open by `initiallyOpen`; Open all / Close all set every row. */
export function useOpenRows(initiallyOpen: Iterable<string> = []) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(initiallyOpen));
  const toggle = useCallback(
    (id: string) =>
      setOpen((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );
  const openRow = useCallback(
    (id: string) => setOpen((prev) => (prev.has(id) ? prev : new Set(prev).add(id))),
    [],
  );
  const setAll = useCallback((ids: string[]) => setOpen(new Set(ids)), []);
  return { open, toggle, openRow, setAll };
}
export type OpenRows = ReturnType<typeof useOpenRows>;

/** "10 tickets · 4 S, 6 M · 6 chores, 4 features". */
export function ticketTotals(rows: Pick<TicketRow, "size" | "type">[]): string {
  const n = rows.length;
  const sizes = (["S", "M", "L"] as const)
    .map((s) => [s, rows.filter((r) => r.size === s).length] as const)
    .filter(([, c]) => c > 0)
    .map(([s, c]) => `${c} ${s}`);
  const typeCounts = new Map<string, number>();
  for (const r of rows) if (r.type) typeCounts.set(r.type, (typeCounts.get(r.type) ?? 0) + 1);
  const types = [...typeCounts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t, c]) => `${c} ${c === 1 ? t : `${t}s`}`);
  return [`${n} ${n === 1 ? "ticket" : "tickets"}`, sizes.join(", "), types.join(", ")]
    .filter(Boolean)
    .join(" · ");
}

export function TicketRows({
  rows,
  label,
  state,
}: {
  rows: TicketRow[];
  /** The list's accessible name, e.g. "Drafted tickets". */
  label: string;
  /** Open state from `useOpenRows`, when the caller opens rows itself (a question link). */
  state?: OpenRows;
}) {
  const own = useOpenRows();
  const { open, toggle, setAll } = state ?? own;
  const openable = rows.filter(hasDetails).map((r) => r.id);
  const allOpen = openable.length > 0 && openable.every((id) => open.has(id));
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground tabular-nums">{ticketTotals(rows)}</p>
        {openable.length > 1 && (
          <Button
            variant="ghost"
            size="sm"
            className="h-11 text-xs sm:h-7"
            onClick={() => setAll(allOpen ? [] : openable)}
          >
            {allOpen ? "Close all" : "Open all"}
          </Button>
        )}
      </div>
      <ol aria-label={label} className="divide-y divide-border rounded-md border border-border">
        {rows.map((r) => (
          <Row key={r.id} row={r} open={open.has(r.id)} onToggle={() => toggle(r.id)} />
        ))}
      </ol>
    </div>
  );
}

const hasDetails = (r: TicketRow) =>
  !r.link && r.details !== undefined && r.details !== null && r.details !== false;

function Row({ row: r, open, onToggle }: { row: TicketRow; open: boolean; onToggle: () => void }) {
  const detailsId = useId();
  const title = r.link ? `${r.link.ticketKey}: ${r.title}` : r.title;
  const name = r.number === undefined ? title : `${r.number}. ${title}`;
  const preview = r.body ? firstSentence(r.body) : "";
  const openable = hasDetails(r);
  const head = (
    <>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {openable && (
          <ChevronRight
            aria-hidden
            className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
          />
        )}
        {r.number !== undefined && (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">{r.number}.</span>
        )}
        {r.link ? (
          <TicketKey
            projectId={r.link.projectId}
            ticketKey={r.link.ticketKey}
            title={r.title}
            className="min-w-0 flex-1 font-medium wrap-anywhere"
          />
        ) : (
          <InlineMarkdown noLinks className="min-w-0 flex-1 font-medium wrap-anywhere">
            {r.title}
          </InlineMarkdown>
        )}
        {r.badges}
        <TypeMarker type={r.type} />
        {r.size && <Badge>{r.size}</Badge>}
      </span>
      {(preview || r.blockedBy) && (
        <span className={`block text-xs text-muted-foreground ${openable ? "pl-6" : ""}`}>
          {preview && (
            <InlineMarkdown noLinks className="line-clamp-2 wrap-anywhere sm:line-clamp-1">
              {preview}
            </InlineMarkdown>
          )}
          {r.blockedBy && <span className="block">{r.blockedBy}</span>}
        </span>
      )}
    </>
  );
  return (
    <li
      aria-label={name}
      className={`text-sm ${r.attention ? "border-l-2 border-l-attention" : ""} ${open ? "bg-raised" : ""}`}
    >
      {openable ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={onToggle}
          className="block min-h-11 w-full space-y-0.5 px-2 py-1.5 text-left hover:bg-muted sm:min-h-9"
        >
          {head}
        </button>
      ) : (
        <div className="space-y-0.5 px-2 py-1.5">{head}</div>
      )}
      {openable && open && (
        <div id={detailsId} className="space-y-2 px-2 pb-2 pl-8">
          {r.details}
        </div>
      )}
    </li>
  );
}
