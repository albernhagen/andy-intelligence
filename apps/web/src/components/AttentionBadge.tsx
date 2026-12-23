import { useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { ATTENTION, attention, attentionBreakdown, attentionLabel } from "@andy/domain";
import type { AttentionLevel, AttentionTicket } from "@andy/domain";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Hover this long before the popover opens, so moving across a lane opens nothing. */
const OPEN_DELAY_MS = 300;

/** Keeps an event from the card or row the badge sits in: no navigation, drag or pick. */
const keep = (e: SyntheticEvent) => e.stopPropagation();

/** Enter and Space open the popover, not the card's drag (dnd-kit listens for them). */
function keepKeys(e: KeyboardEvent) {
  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
}

/**
 * An epic's or milestone's Attention (AI-1050): the highest among its tickets, as the API reads
 * it, worded "up to high attention". Nothing when none of its tickets is scored.
 */
export function GroupAttentionBadge({ level }: { level: AttentionLevel | null }) {
  if (!level) return null;
  return (
    <Badge
      data-attention={level}
      variant={level === "high" ? "attention" : "default"}
      title={`The highest ${ATTENTION} among its tickets`}
    >
      up to {attentionLabel(level)}
    </Badge>
  );
}

/**
 * A ticket's Attention as one badge (AI-1048) in place of separate risk and confidence markers.
 * Hover, focus or a click (a tap on a phone) opens a popover listing size, risk, the two impacts and
 * confidence, each with refine's reason; Esc, blur or a click elsewhere closes it. Reasons
 * are untrusted text, drawn as plain text. Nothing when the ticket has no Attention.
 *
 * It may sit inside a card that is a link and a drag handle (`BoardCard`): its events stop here.
 */
export function AttentionBadge({ ticket }: { ticket: AttentionTicket }) {
  const [open, setOpen] = useState(false);
  const level = attention(ticket);
  if (!level) return null;
  const label = attentionLabel(level);
  const parts = attentionBreakdown(ticket);
  return (
    <Tooltip open={open} onOpenChange={setOpen} delayDuration={OPEN_DELAY_MS}>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-attention={level}
          onPointerDown={keep}
          onKeyDown={keepKeys}
          onClick={(e) => {
            // preventDefault also stops the tooltip's own close-on-click.
            e.preventDefault();
            e.stopPropagation();
            setOpen(true);
          }}
          className="inline-flex items-center rounded-md focus-visible:outline-2 focus-visible:outline-ring max-sm:min-h-11"
        >
          <Badge variant={level === "high" ? "attention" : "default"}>{label}</Badge>
        </button>
      </TooltipTrigger>
      <TooltipContent
        data-attention-popover
        onPointerDown={keep}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className="w-80 max-w-[calc(100vw-2rem)] space-y-1 border border-border bg-raised px-3 py-2 text-foreground"
      >
        <p className="font-medium">
          {ATTENTION}: {level}
        </p>
        <dl className="space-y-1">
          {parts.map((p) => (
            <div key={p.label}>
              <dt className="text-muted-foreground">
                {p.label}: {p.value}
              </dt>
              {p.reason && <dd className="break-words">{p.reason}</dd>}
            </div>
          ))}
        </dl>
      </TooltipContent>
    </Tooltip>
  );
}
