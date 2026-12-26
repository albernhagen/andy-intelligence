import type { Ticket } from "@andy/contracts";
import { useTicketSave } from "@/components/InlineEdit";
import { PanelSelect } from "@/components/PanelSelect";
import { TicketKey } from "@/components/TicketKey";

/**
 * The ticket this one came from (AI-1198, ADR-0559), usually the ticket a bug was filed against.
 * The picker lists the project's tickets that are not archived, except this one. A stored source
 * missing from the loaded list shows a plain placeholder. The value comes from the ticket, so a
 * refused save leaves the previous one in place beside the error.
 */
export function SourceTicket({ ticket: t, tickets }: { ticket: Ticket; tickets: Ticket[] }) {
  const s = useTicketSave(t, "Source ticket");
  const source = t.sourceTicketId ? tickets.find((o) => o.id === t.sourceTicketId) : undefined;
  const options = tickets
    .filter((o) => o.id !== t.id && !o.archived)
    .map((o) => ({ value: o.id, label: `${o.key}: ${o.title}` }));
  // A stored source that is archived or not loaded still needs an item to show as selected.
  if (t.sourceTicketId && !options.some((o) => o.value === t.sourceTicketId))
    options.push({
      value: t.sourceTicketId,
      label: source ? `${source.key}: ${source.title}` : "Another ticket",
    });
  return (
    <section aria-label="Source ticket" className="space-y-1">
      <PanelSelect
        label="Source ticket"
        value={t.sourceTicketId ?? ""}
        options={[{ value: "", label: "None" }, ...options]}
        disabled={s.pending}
        onValueChange={(v) => s.save({ sourceTicketId: v === "" ? null : v })}
      />
      {source && (
        <TicketKey
          projectId={source.projectId}
          ticketKey={source.key}
          title={source.title}
          keyClassName="tabular-nums"
          className="block truncate text-xs underline"
        />
      )}
      {s.error}
    </section>
  );
}
