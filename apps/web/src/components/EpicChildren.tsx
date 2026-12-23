import type * as React from "react";
import { TicketKey } from "@/components/TicketKey";
import { useQuery } from "@tanstack/react-query";
import { Loading, QueryError } from "@/components/Status";
import {
  formatMoney,
  formatRemaining,
  formatTokens,
  formatUnknown,
  noBuildEstimate,
} from "@/components/TicketCostLine";
import { GroupAttentionBadge } from "@/components/AttentionBadge";
import { StageBadge } from "@/components/TicketMarkers";
import { TicketRows, type TicketRow } from "@/components/tickets/TicketRows";
import { Badge } from "@/components/ui/badge";
import { unwrap, useApi } from "@/lib/api";
import type { components } from "@/lib/api.gen";
import { showsError, useLivePoll } from "@/lib/live";
import { useTickets } from "@/lib/queries";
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
 * The epic's lead (AI-336): its tickets with progress, then its milestone (a slot the panel fills).
 */
export function EpicChildren({
  milestone,
  epicKey,
  ...path
}: TicketPath & { milestone?: React.ReactNode; epicKey: string }) {
  return (
    <>
      <EpicTickets path={path} epicKey={epicKey} />
      {milestone}
    </>
  );
}

/** The epic's tickets in dependency order, with progress and summed cost. */
function EpicTickets({ path, epicKey }: { path: TicketPath; epicKey: string }) {
  const rollup = useEpicRollup(path);
  const r = rollup.data;
  return (
    <section aria-label="Tickets" className="space-y-2">
      <h3 className="heading-section">Tickets</h3>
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
          <div className="flex flex-wrap items-center gap-2">
            <p aria-label="Epic progress" className="text-sm text-muted-foreground tabular-nums">
              {formatEpicRollup(r)}
            </p>
            {/* AI-1050: the highest Attention among its tickets, read with the roll-up. */}
            <GroupAttentionBadge level={r.attention} />
          </div>
          <BuildEstimate projectId={path.projectId} epicKey={epicKey} />
          {r.partial && (
            <p className="text-xs text-muted-foreground">
              Cost may miss some tickets&apos; agent tasks: it fills in as this panel is read again.
            </p>
          )}
          <EpicTicketRows projectId={path.projectId} rollup={r} />
        </>
      )}
    </section>
  );
}

/**
 * The epic's tickets as scannable rows (AI-637, the shared `TicketRows`): `KEY: title` linking to
 * the ticket, type, size, stage and open blockers on one line, the body's first sentence under it.
 * Bodies come from the project's ticket list (shared cache); a row shows none until it loads.
 */
export function EpicTicketRows({ projectId, rollup }: { projectId: string; rollup: EpicRollup }) {
  const tickets = useTickets(projectId);
  const byKey = new Map((tickets.data ?? []).map((t) => [t.key, t]));
  const rows: TicketRow[] = rollup.children.map((c) => ({
    id: c.id,
    title: c.title,
    type: c.type,
    size: c.size,
    body: byKey.get(c.key)?.body,
    attention: byKey.get(c.key)?.needsAttention ?? false,
    link: { projectId, ticketKey: c.key },
    badges: (
      <>
        <StageBadge stage={c.stage} archived={false} />
        {c.openBlockers.length > 0 && (
          <Badge variant="danger">
            Blocked by{" "}
            {c.openBlockers.map((k, i) => (
              <span key={k}>
                {i > 0 && ", "}
                <TicketKey ticketKey={k} projectId={projectId} />
              </span>
            ))}
          </Badge>
        )}
      </>
    ),
  }));
  return <TicketRows rows={rows} label="Tickets of this epic" />;
}

/**
 * An epic's tickets as rows where the epic is one of many (a milestone's page, the roadmap's
 * decision pane): read on mount, with its own loading and error lines (AI-637).
 */
export function EpicTicketsBrief({ path, epicKey }: { path: TicketPath; epicKey: string }) {
  const rollup = useEpicRollup(path);
  const r = rollup.data;
  return (
    <section aria-label={`Tickets of ${epicKey}`} className="space-y-1">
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
      {r && r.children.length > 0 && <EpicTicketRows projectId={path.projectId} rollup={r} />}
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
