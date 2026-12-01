import type * as React from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { NightLaunch } from "@/components/NightLaunch";
import { Loading, QueryError } from "@/components/Status";
import { formatMoney, formatTokens, formatUnknown } from "@/components/TicketCostLine";
import { StageBadge, TypeMarker } from "@/components/TicketMarkers";
import { Badge } from "@/components/ui/badge";
import { unwrap, useApi } from "@/lib/api";
import type { components } from "@/lib/api.gen";
import { showsError, useLivePoll } from "@/lib/live";

type EpicRollup = components["schemas"]["EpicRollup"];
type TicketPath = { projectId: string; ticketId: string };

/**
 * An epic's children and roll-up (AI-85), computed by the API on read; cost from the stored
 * totals (AI-455). Polled slowly: it changes only when a ticket moves or an agent task ends.
 */
export function useEpicRollup(path: TicketPath) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["epic", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/epic", { params: { path } }),
      ),
  });
}

/**
 * "3 of 5 done · Cost $0.42 paid, ~$1.50 subscription (estimate) · 1.2M tokens in, 34K out", with
 * "partial" when the stored totals may miss tickets or older tasks (AI-455).
 */
export function formatEpicRollup(r: Pick<EpicRollup, "progress" | "cost" | "partial">): string {
  const { cost } = r;
  const allUnknown = cost.unknownRuns === cost.completedRuns;
  return [
    `${r.progress.done} of ${r.progress.total} done`,
    ...(cost.completedRuns === 0
      ? []
      : [formatMoney(cost, r.partial), formatTokens(cost), !allUnknown && formatUnknown(cost)]),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The epic's lead (AI-336): its tickets with progress, then its milestone (a slot the panel fills),
 * then Plan the night once it has tickets.
 */
export function EpicChildren({ milestone, ...path }: TicketPath & { milestone?: React.ReactNode }) {
  const rollup = useEpicRollup(path);
  const r = rollup.data;
  return (
    <>
      <EpicTickets path={path} />
      {milestone}
      {r && r.children.length > 0 && <NightLaunch {...path} />}
    </>
  );
}

/** The epic's tickets in dependency order, with progress and summed cost. */
function EpicTickets({ path }: { path: TicketPath }) {
  const rollup = useEpicRollup(path);
  const r = rollup.data;
  return (
    <section aria-label="Tickets" className="space-y-2">
      <h3 className="text-sm font-medium">Tickets</h3>
      {rollup.isPending && <Loading />}
      {showsError(rollup) && (
        <QueryError
          error={rollup.error}
          what="the epic's tickets"
          onRetry={() => void rollup.refetch()}
        />
      )}
      {r && r.children.length === 0 && (
        <p className="text-sm text-muted-foreground">No tickets under this epic yet.</p>
      )}
      {r && r.children.length > 0 && (
        <>
          <p aria-label="Epic progress" className="text-sm text-muted-foreground tabular-nums">
            {formatEpicRollup(r)}
          </p>
          {r.partial && r.cost.completedRuns > 0 && (
            <p className="text-xs text-muted-foreground">
              Cost may miss older agent tasks: the stored totals reached a read limit.
            </p>
          )}
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {r.children.map((c) => (
              <li key={c.id} className="flex min-h-8 flex-wrap items-center gap-2 px-2 py-1">
                <Link
                  to="/p/$projectId/t/$ticketRef"
                  params={{ projectId: path.projectId, ticketRef: c.key }}
                  className="min-w-0 flex-1 truncate hover:underline"
                >
                  <span className="text-muted-foreground tabular-nums">{c.key}:</span> {c.title}
                </Link>
                <TypeMarker type={c.type} />
                {c.size && <Badge>{c.size}</Badge>}
                <StageBadge stage={c.stage} archived={false} />
                {c.openBlockers.length > 0 && (
                  <Badge variant="danger">Blocked by {c.openBlockers.join(", ")}</Badge>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
