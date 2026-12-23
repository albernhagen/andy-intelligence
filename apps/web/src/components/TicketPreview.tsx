import { useQuery } from "@tanstack/react-query";
import type { Ticket } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { ticketQueryKey } from "@/lib/ticket-queries";
import { STAGE_LABELS, typeLabel } from "@/lib/tickets";

/** How long a preview's ticket read stays fresh: hovering the same link again reads nothing. */
const PREVIEW_FRESH_MS = 60_000;
/** Characters of the description the card shows. */
const EXCERPT_CHARS = 220;

/** The description's opening as one plain line: markdown marks dropped, whitespace folded. */
export function excerpt(body: string, max = EXCERPT_CHARS): string {
  const plain = body
    .replace(/[`*_#>]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}

/**
 * The card a ticket-key link shows on hover or focus (AI-956): key, stage, type, size, the full
 * title and the opening of the description. Mounted only while the card is open, so a page full
 * of links reads nothing until Andy hovers one; the read is shared with the ticket page's cache
 * and never polled. The title the link was given shows at once and stays if the read fails.
 */
export function TicketPreview({
  ticketKey,
  projectId,
  title,
}: {
  ticketKey: string;
  projectId: string;
  title?: string | null | undefined;
}) {
  const api = useApi();
  const ticket = useQuery({
    queryKey: ticketQueryKey(projectId, ticketKey),
    queryFn: async (): Promise<Ticket> =>
      unwrap(await api.GET("/api/tickets/{key}", { params: { path: { key: ticketKey } } })),
    staleTime: PREVIEW_FRESH_MS,
    retry: false,
  });
  const t = ticket.data;
  const shownTitle = t?.title ?? title;
  const body = t ? excerpt(t.body) : "";
  return (
    <span data-ticket-preview={ticketKey} className="block space-y-1 text-left">
      <span className="flex flex-wrap items-baseline gap-x-2 text-xs opacity-80">
        <span className="font-medium tabular-nums">{ticketKey}</span>
        {t && (
          <>
            <span>{STAGE_LABELS[t.stage]}</span>
            <span>{typeLabel(t.type)}</span>
            {t.size && <span>Size {t.size}</span>}
          </>
        )}
      </span>
      {shownTitle ? (
        <span className="block text-sm font-medium">{shownTitle}</span>
      ) : (
        ticket.isPending && <span className="block text-xs opacity-80">Loading…</span>
      )}
      {body && <span className="line-clamp-3 block text-xs opacity-80">{body}</span>}
    </span>
  );
}
