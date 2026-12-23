import type { BaselineRollout, RolloutState } from "@andy/contracts";
import { Link } from "@tanstack/react-router";
import { Badge } from "@/components/ui/badge";
import { Loading, QueryError } from "@/components/Status";
import { showsError } from "@/lib/live";
import { useBaselineRollouts } from "@/lib/baseline-queries";
import type { ProjectSettingsSectionId } from "@/lib/project-settings-sections";

/** The project's Platform files settings section, where its own repos' rows are. */
const PLATFORM_FILES: ProjectSettingsSectionId = "baseline";

const STATE_TEXT: Record<RolloutState, string> = {
  applied: "Applied",
  in_progress: "In progress",
  failed: "Failed",
  not_checked: "Not checked",
};

const STATE_BADGE: Record<RolloutState, "success" | "running" | "danger" | "attention"> = {
  applied: "success",
  in_progress: "running",
  failed: "danger",
  not_checked: "attention",
};

const ORDER: RolloutState[] = ["failed", "not_checked", "in_progress", "applied"];

/**
 * Platform files rollouts (AI-1057), on the platform source project's Platform files settings in
 * place of its source repo's row: one row per platform change (the latest platform files version,
 * each manual update) with every managed project's state, only projects the caller can read.
 * MCP: `baseline_status` without a project.
 */
export function BaselineRollouts() {
  const query = useBaselineRollouts();
  if (query.isPending) return <Loading />;
  if (query.data === undefined || showsError(query))
    return (
      <QueryError
        error={query.error}
        what="the platform rollouts"
        onRetry={() => void query.refetch()}
      />
    );
  const { connected, rollouts } = query.data;
  if (!connected)
    return (
      <p className="text-sm text-muted-foreground">Connect GitHub to read the platform rollouts.</p>
    );
  if (rollouts.length === 0)
    return <p className="text-sm text-muted-foreground">No managed project to roll out to.</p>;
  return (
    <ul aria-label="Platform rollouts" className="space-y-2">
      {rollouts.map((r) => (
        <Rollout key={`${r.kind}:${r.key}`} rollout={r} />
      ))}
    </ul>
  );
}

function Rollout({ rollout: r }: { rollout: BaselineRollout }) {
  const summary = ORDER.filter((s) => r.counts[s] > 0)
    .map((s) => `${r.counts[s]} ${STATE_TEXT[s].toLowerCase()}`)
    .join(" · ");
  return (
    <li className="space-y-1 rounded-md border border-border px-3 py-2 text-sm">
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="font-medium">{r.title}</h4>
        <span className="text-xs text-muted-foreground tabular-nums">{summary}</span>
      </div>
      <ul aria-label={`${r.title} projects`} className="divide-y divide-border">
        {r.projects.map((p) => (
          <li key={p.projectId} className="space-y-0.5 py-1">
            <div className="flex flex-wrap items-baseline gap-2">
              <Badge variant={STATE_BADGE[p.state]}>{STATE_TEXT[p.state]}</Badge>
              <Link
                to="/p/$projectId/settings"
                params={{ projectId: p.projectId }}
                hash={PLATFORM_FILES}
                className="font-medium underline underline-offset-2"
              >
                {p.name}
              </Link>
              {p.ticketKey && (
                <Link
                  to="/p/$projectId/t/$ticketRef"
                  params={{ projectId: p.projectId, ticketRef: p.ticketKey }}
                  className="text-xs font-medium underline underline-offset-2 tabular-nums"
                >
                  {p.ticketKey}
                </Link>
              )}
              {p.prUrl && (
                <a className="text-xs underline" href={p.prUrl} target="_blank" rel="noreferrer">
                  Update PR
                </a>
              )}
            </div>
            {p.note && <p className="text-xs text-muted-foreground">{p.note}</p>}
          </li>
        ))}
      </ul>
    </li>
  );
}
