import type * as React from "react";
import { TicketKey } from "@/components/TicketKey";
import { useQuery } from "@tanstack/react-query";
import { NightLaunch } from "@/components/NightLaunch";
import { Loading, QueryError } from "@/components/Status";
import {
  formatMoney,
  formatRemaining,
  formatTokens,
  formatUnknown,
  noBuildEstimate,
} from "@/components/TicketCostLine";
import { StageBadge, TypeMarker } from "@/components/TicketMarkers";
import { Badge } from "@/components/ui/badge";
import { unwrap, useApi } from "@/lib/api";
import type { components } from "@/lib/api.gen";
import { showsError, useLivePoll } from "@/lib/live";
import { useRoadmap } from "@/lib/roadmap";
import { progressText } from "@/lib/format";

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
 * "3 of 5 done · Cost so far: $0.42 paid, ~$1.50 subscription use at API prices · 1.2M tokens in,
 * 34K out", with
 * "partial" when the stored totals may miss tickets or older tasks (AI-455).
 */
export function formatEpicRollup(r: Pick<EpicRollup, "progress" | "cost" | "partial">): string {
  const { cost } = r;
  const allUnknown = cost.unknownRuns === cost.completedRuns;
  return [
    progressText(r.progress.done, r.progress.total),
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
export function EpicChildren({
  milestone,
  epicKey,
  ...path
}: TicketPath & { milestone?: React.ReactNode; epicKey: string }) {
  const rollup = useEpicRollup(path);
  const r = rollup.data;
  return (
    <>
      <EpicTickets path={path} epicKey={epicKey} />
      {milestone}
      {r && r.children.length > 0 && <NightLaunch {...path} />}
    </>
  );
}

/** The epic's tickets in dependency order, with progress and summed cost. */
function EpicTickets({ path, epicKey }: { path: TicketPath; epicKey: string }) {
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
        <>
          <p className="text-sm text-muted-foreground">No tickets under this epic yet.</p>
          <p aria-label="Epic build estimate" className="text-sm text-muted-foreground">
            {noBuildEstimate(NOTHING_LEFT, 0)}
          </p>
        </>
      )}
      {r && r.children.length > 0 && (
        <>
          <p aria-label="Epic progress" className="text-sm text-muted-foreground tabular-nums">
            {formatEpicRollup(r)}
          </p>
          <BuildEstimate projectId={path.projectId} epicKey={epicKey} />
          {r.partial && (
            <p className="text-xs text-muted-foreground">
              Cost may miss some tickets&apos; agent tasks: it fills in as this panel is read again.
            </p>
          )}
          <ul className="divide-y divide-border rounded-md border border-border text-sm">
            {r.children.map((c) => (
              <li key={c.id} className="flex min-h-8 flex-wrap items-center gap-2 px-2 py-1">
                <TicketKey
                  projectId={path.projectId}
                  ticketKey={c.key}
                  title={c.title}
                  className="min-w-0 flex-1 truncate"
                />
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

const NOTHING_LEFT = {
  remainingLowUsd: 0,
  remainingHighUsd: 0,
  estimatedTickets: 0,
  unestimatedTickets: 0,
};

/**
 * What the epic's unfinished tickets are likely to cost to build (AI-516), from the roadmap's read
 * (shared with the Roadmap screen), or why there is no estimate yet. Nothing once all are done.
 */
function BuildEstimate({ projectId, epicKey }: { projectId: string; epicKey: string }) {
  const epics = useRoadmap(projectId).data?.projects[0]?.epics;
  const epic = epics?.flatMap((e) => [e, ...e.children]).find((e) => e.key === epicKey);
  if (!epic) return null;
  const text =
    formatRemaining(epic.estimate) ?? noBuildEstimate(epic.estimate, epic.progress.total);
  if (!text) return null;
  return (
    <p aria-label="Epic build estimate" className="text-sm text-muted-foreground tabular-nums">
      {text}
    </p>
  );
}
