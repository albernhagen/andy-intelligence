import type { Ticket } from "@andy/contracts";
import { attention } from "@andy/domain";
import { AttentionBadge } from "@/components/AttentionBadge";
import { Badge } from "@/components/ui/badge";

/**
 * The ticket's Start score: its size and one Attention badge (AI-1048), whose popover lists each
 * part with refine's reason. Nothing until refine has scored risk or an impact.
 */
export function ScoreReasons({ ticket: t }: { ticket: Ticket }) {
  if (!attention(t)) return null;
  return (
    <section aria-label="Start score" className="space-y-2">
      <h3 className="heading-section">Start score</h3>
      <p className="flex flex-wrap items-center gap-1">
        {t.size && <Badge title="Size">{t.size}</Badge>}
        <AttentionBadge ticket={t} />
      </p>
    </section>
  );
}
