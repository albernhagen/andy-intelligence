import type { DashboardRun } from "@andy/contracts";
import { TicketKey } from "@/components/TicketKey";

/** A costliest-task row's tickets: its own, or a verify task's (AI-623), each a link. */
export function RunTickets({ run }: { run: DashboardRun }) {
  if (run.ticketKey) return <TicketKey projectId={run.projectId} ticketKey={run.ticketKey} />;
  if (run.verifyTicketKeys.length === 0) {
    return <span className="text-muted-foreground">No ticket</span>;
  }
  return (
    <span className="flex flex-wrap gap-x-2">
      {run.verifyTicketKeys.map((key) => (
        <TicketKey key={key} projectId={run.projectId} ticketKey={key} />
      ))}
    </span>
  );
}
