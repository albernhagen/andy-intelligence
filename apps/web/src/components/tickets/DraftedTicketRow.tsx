import type { ReactNode } from "react";
import type { DraftedTicket } from "@andy/contracts";
import { InlineMarkdown, Markdown } from "@/components/Markdown";
import type { TicketRow } from "@/components/tickets/TicketRows";

/**
 * One drafted ticket (not created yet) as a `TicketRows` row (AI-636, AI-637): number, title,
 * type, size and first sentence on the row; size reason, body, acceptance criteria, touches and
 * blockers when it opens. `siblings` are the drafted tickets its `blockedBy` indexes name. The
 * epic breakdown adds its questions through `extra`; the milestone interview's proposal uses it as is.
 */
export function draftedTicketRow({
  id,
  ticket: t,
  index,
  siblings,
  badges,
  attention,
  extra,
}: {
  id: string;
  ticket: DraftedTicket;
  index: number;
  siblings: readonly Pick<DraftedTicket, "title">[];
  badges?: ReactNode;
  attention?: boolean;
  extra?: ReactNode;
}): TicketRow {
  const name = (b: number) => `${b + 1}. ${siblings[b]?.title ?? "?"}`;
  return {
    id,
    number: index + 1,
    title: t.title,
    type: t.type,
    size: t.size,
    body: t.body,
    attention,
    badges,
    blockedBy:
      t.blockedBy.length > 0
        ? `Blocked by ${t.blockedBy.map((b) => `${b + 1}.`).join(", ")}`
        : undefined,
    details: (
      <>
        <p className="text-xs text-muted-foreground">
          Size {t.size}: <InlineMarkdown>{t.sizeReason}</InlineMarkdown>
        </p>
        <Markdown breaks className="wrap-anywhere">
          {t.body}
        </Markdown>
        <div>
          <h5 className="text-xs font-medium text-muted-foreground">Acceptance criteria</h5>
          <ul aria-label="Acceptance criteria" className="list-disc space-y-0.5 pl-5">
            {t.acceptanceCriteria.map((c, j) => (
              <li key={j} className="wrap-anywhere">
                <InlineMarkdown>{c}</InlineMarkdown>
              </li>
            ))}
          </ul>
        </div>
        {t.touches.length > 0 && (
          <p className="text-xs text-muted-foreground wrap-anywhere">
            Touches: {t.touches.join(", ")}
          </p>
        )}
        {t.blockedBy.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Blocked by: {t.blockedBy.map(name).join("; ")}
          </p>
        )}
        {extra}
      </>
    ),
  };
}
