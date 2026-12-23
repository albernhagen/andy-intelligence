import { Link } from "@tanstack/react-router";
import type { ProjectIdle } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";
import { idleReasonText, lastMergeText, openStallsText, stallLineText } from "@/lib/dashboard-text";

/**
 * All projects: each project's last merge, why it is idle, whether it stalled (AI-1064), and its
 * open stalls: open tickets and PRs nothing moves (AI-987), each with what was done about it
 * (AI-988).
 */
export function ProjectActivity({ idle }: { idle: ProjectIdle[] }) {
  const stalls = idle.flatMap((p) => p.stalls.map((s) => ({ projectId: p.projectId, ...s })));
  return (
    <section
      aria-label="Activity"
      className="min-w-0 space-y-2 rounded-lg border border-border bg-raised p-3"
    >
      <h3 className="heading-section">Activity</h3>
      {/* A phone scrolls the table in its own box, not the page (design.md "Phone"). */}
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="h-8 text-left">
              <th className="font-normal">Project</th>
              <th className="font-normal">Last merge</th>
              <th className="text-right font-normal">Ready</th>
              <th className="text-right font-normal">Stalls</th>
              <th className="font-normal">Idle reason</th>
            </tr>
          </thead>
          <tbody>
            {idle.map((p) => (
              <tr key={p.projectId} className="h-8 border-t border-border">
                <td>
                  <Link
                    to="/p/$projectId"
                    params={{ projectId: p.projectId }}
                    className="underline-offset-2 hover:underline"
                  >
                    {p.key}
                  </Link>
                  {p.stalled && (
                    <Badge variant="attention" className="ml-2">
                      Stalled
                    </Badge>
                  )}
                </td>
                <td className="tabular-nums">{lastMergeText(p)}</td>
                <td className="text-right tabular-nums">{p.readyTickets}</td>
                <td className="text-right tabular-nums">{openStallsText(p)}</td>
                <td className="text-muted-foreground">{idleReasonText(p)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {stalls.length > 0 && (
        <ul aria-label="Stalls" className="space-y-1 text-sm">
          {stalls.map((s) => (
            <li key={`${s.projectId}/${s.ticketKey}`} className="flex flex-wrap gap-x-2">
              <Link
                to="/p/$projectId/t/$ticketRef"
                params={{ projectId: s.projectId, ticketRef: s.ticketKey }}
                className="tabular-nums underline-offset-2 hover:underline"
              >
                {s.ticketKey}
              </Link>
              <span className="text-muted-foreground">{stallLineText(s)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
