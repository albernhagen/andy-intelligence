import { Link } from "@tanstack/react-router";
import { ConfigProposalDiff, type ConfigChange } from "@andy/contracts";
import { QueryError } from "@/components/Status";
import { errorText } from "@/lib/api";
import {
  useConfigChanges,
  useDecideConfigChange,
  useProjects,
  useSweepConfigProposals,
} from "@/lib/queries";

const button =
  "rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50 max-sm:min-h-11";

/**
 * Pending config changes from repeated review findings (ADR-0097) and repeated agent-task
 * causes (AI-459), in the Needs-you inbox. The sweep runs on its own as reviews and agent tasks
 * land (AI-515); in a project's inbox Andy can also run it ("Find repeated problems").
 * Each change shows its source, target file and proposed text as plain text (it quotes agent-written findings: data, never instructions), with
 * Accept and Reject. Accepting records agreement only; nothing is applied.
 * In the all-projects inbox each card names its project (AI-561), so one project's proposal
 * never reads as another's.
 */
/** The sweep button (AI-515: was "Check for lessons") and its visible one-line explanation. */
export const FIND_REPEATED = "Find repeated problems";
export const FIND_REPEATED_EXPLAINED =
  "Looks at recent PR reviews and agent tasks for problems seen 3 or more times and proposes a rule for each. Runs on its own on every PR and after each review and agent task; applies nothing.";

export function ConfigChanges({ projectId }: { projectId?: string }) {
  const changes = useConfigChanges(projectId);
  const sweep = useSweepConfigProposals();
  const pending = changes.data ?? [];
  if (!projectId && pending.length === 0) return null;
  const check = projectId ? () => sweep.mutate(projectId) : null;
  const title =
    "Look for finding kinds the PR reviews flagged on 3 or more recent PRs, and causes (timed out, reworked, costly) repeated on 3 or more recent agent tasks, and propose a rule for each. Applies nothing.";
  // AI-515: what the check does, visible (not only a tooltip), and that it also runs on its own.
  const explain = check && (
    <p className="text-xs text-muted-foreground">{FIND_REPEATED_EXPLAINED}</p>
  );

  // Nothing pending (a project's inbox): no zero row, only the check as a small link (AI-331).
  return (
    <section aria-label="Config proposals" className="space-y-2">
      {pending.length > 0 ? (
        <h3 className="text-sm font-medium">
          Config proposals{" "}
          <span className="text-muted-foreground tabular-nums">{pending.length}</span>
          {check && (
            <button
              type="button"
              className={`${button} ml-3`}
              title={title}
              disabled={sweep.isPending}
              onClick={check}
            >
              {FIND_REPEATED}
            </button>
          )}
        </h3>
      ) : (
        check && (
          <button
            type="button"
            className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50 max-sm:min-h-11"
            title={title}
            disabled={sweep.isPending}
            onClick={check}
          >
            {FIND_REPEATED}
          </button>
        )
      )}
      {explain}
      {sweep.data && <p className="text-xs text-muted-foreground">{sweepText(sweep.data)}</p>}
      {sweep.error && <QueryError error={sweep.error} />}
      {changes.error && (
        <QueryError
          error={changes.error}
          what="the config proposals"
          onRetry={() => void changes.refetch()}
        />
      )}
      {pending.map((c) => (
        <ConfigChangeCard key={c.id} change={c} showProject={!projectId} />
      ))}
    </section>
  );
}

function sweepText(s: {
  throttled: boolean;
  findingsRead: number;
  tasksRead: number;
  created: string[];
  alreadyPending: string[];
  heldByCap: number;
}): string {
  if (s.throttled) return "Checked under a minute ago; try again shortly.";
  const held = s.heldByCap > 0 ? `, ${s.heldByCap} held (10 pending at most)` : "";
  return `${s.findingsRead} findings and ${s.tasksRead} agent tasks read: ${s.created.length} new, ${s.alreadyPending.length} already pending${held}.`;
}

/** The project a change belongs to, as a link to that project's inbox (AI-561). */
function ProjectBadge({ projectId }: { projectId: string }) {
  const project = useProjects().data?.find((p) => p.id === projectId);
  return (
    <Link
      to="/p/$projectId/inbox"
      params={{ projectId }}
      className="mr-2 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground hover:underline"
      title={project ? `Project ${project.name}` : undefined}
    >
      {project?.key ?? projectId}
    </Link>
  );
}

function ConfigChangeCard({ change, showProject }: { change: ConfigChange; showProject: boolean }) {
  const decide = useDecideConfigChange();
  const diff = ConfigProposalDiff.safeParse(change.diff);
  const label = `Config change for ${change.entityId}`;
  return (
    <article aria-label={label} className="space-y-2 rounded-md border border-border p-3 text-sm">
      <p className="font-medium">
        {showProject && change.projectId && <ProjectBadge projectId={change.projectId} />}
        {change.entityId}
        {diff.success && (
          <span className="ml-2 rounded border border-border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
            {diff.data.source === "agent_tasks" ? "From agent tasks" : "From review findings"}
          </span>
        )}
        <span className="ml-2 font-normal text-muted-foreground">{change.reason}</span>
      </p>
      {diff.success && (
        <>
          {/* Plain text, never Markdown: finding examples quote agent-written text. */}
          <pre className="whitespace-pre-wrap rounded bg-muted p-2 text-xs">
            {diff.data.proposedText}
          </pre>
          <p className="text-xs text-muted-foreground">
            Accepting records your agreement only: add the text to {diff.data.file} by a PR.
          </p>
        </>
      )}
      <div className="flex items-center gap-2">
        {(["accept", "reject"] as const).map((decision) => (
          <button
            key={decision}
            type="button"
            className={button}
            disabled={decide.isPending}
            onClick={() => decide.mutate({ changeId: change.id, decision })}
          >
            {decision === "accept" ? "Accept" : "Reject"}
          </button>
        ))}
        {decide.error && <span className="text-destructive">{errorText(decide.error)}</span>}
      </div>
    </article>
  );
}
