import { TicketKey } from "@/components/TicketKey";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { X } from "lucide-react";
import type { Ticket } from "@andy/contracts";
import { projectOfKey, ticketsByRef } from "@andy/domain";
import { useTicketSave } from "@/components/InlineEdit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PanelSelect } from "@/components/PanelSelect";

/**
 * Blockers are ticket keys in any project (AI-96); entries from before hold same-project ids.
 * A blocker from another project links to its own project, by its key.
 */
export function BlockedBy({ ticket: t, tickets }: { ticket: Ticket; tickets: Ticket[] }) {
  const s = useTicketSave(t, "Blocked by");
  const [key, setKey] = useState("");
  const byRef = ticketsByRef(tickets);
  const candidates = tickets.filter(
    (o) =>
      o.id !== t.id && !o.archived && !t.blockedBy.includes(o.id) && !t.blockedBy.includes(o.key),
  );
  const add = (ref: string, onSaved?: () => void) =>
    s.save({ blockedBy: [...t.blockedBy, ref] }, onSaved);
  return (
    <section aria-label="Blocked by" className="space-y-1">
      <span className="text-xs text-muted-foreground">Blocked by</span>
      {t.blockedBy.length > 0 && (
        <ul className="space-y-1">
          {t.blockedBy.map((ref) => {
            const b = byRef.get(ref);
            const elsewhere = b ? null : projectOfKey(ref);
            return (
              <li key={ref} className="flex items-center justify-between gap-1">
                {b ? (
                  <TicketKey
                    projectId={b.projectId}
                    ticketKey={b.key}
                    title={b.title}
                    keyClassName="tabular-nums"
                    className="truncate underline"
                  />
                ) : elsewhere ? (
                  <Link
                    to="/p/$projectId/t/$ticketRef"
                    params={{ projectId: elsewhere, ticketRef: ref }}
                    className="truncate underline"
                  >
                    {ref} (another project)
                  </Link>
                ) : (
                  <span className="text-muted-foreground">Another ticket</span>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-5 shrink-0 px-1 text-muted-foreground"
                  aria-label={`Remove blocker: ${b?.key ?? ref}`}
                  disabled={s.pending}
                  onClick={() => s.save({ blockedBy: t.blockedBy.filter((x) => x !== ref) })}
                >
                  <X aria-hidden className="size-3.5" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <PanelSelect
        label="Add a blocker"
        hideLabel
        placeholder="Add a ticket…"
        value=""
        disabled={s.pending}
        options={candidates.map((o) => ({ value: o.key, label: `${o.key}: ${o.title}` }))}
        onValueChange={(v) => v && add(v)}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const ref = key.trim().toUpperCase();
          if (ref) add(ref, () => setKey(""));
        }}
      >
        <Input
          aria-label="Add a blocker from another project"
          placeholder="Or a key, e.g. OPS-12"
          className="h-8"
          value={key}
          disabled={s.pending}
          onChange={(e) => setKey(e.target.value)}
        />
      </form>
      {s.error}
    </section>
  );
}
