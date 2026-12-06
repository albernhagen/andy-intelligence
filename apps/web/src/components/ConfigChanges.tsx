import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ConfigProposalDiff, type ConfigChange, type ConfigDecisionResult } from "@andy/contracts";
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
 * Accept and Reject. Accepting has the App open a PR adding the rule to the file (AI-540); the
 * PR's link shows here, and Andy merges it (a kept path). Changes to one file are one group with
 * Accept all (one PR) and Reject all.
 * In the all-projects inbox each card or group names its project (AI-561), so one project's
 * proposal never reads as another's.
 */
/** The sweep button (AI-515: was "Check for lessons") and its visible one-line explanation. */
export const FIND_REPEATED = "Find repeated problems";
export const FIND_REPEATED_EXPLAINED =
  "Looks at recent PR reviews and agent tasks for problems seen 3 or more times and proposes a rule for each. Runs on its own on every PR and after each review and agent task; applies nothing.";

export function ConfigChanges({ projectId }: { projectId?: string }) {
  const changes = useConfigChanges(projectId);
  const sweep = useSweepConfigProposals();
  const [opened, setOpened] = useState<ConfigDecisionResult | null>(null);
  const pending = changes.data ?? [];
  if (!projectId && pending.length === 0 && !opened) return null;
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
      {opened && <OpenedPullRequest result={opened} />}
      {groupByFile(pending).map((group) =>
        group.changes.length === 1 && group.changes[0] ? (
          <ConfigChangeCard
            key={group.key}
            change={group.changes[0]}
            onDecided={setOpened}
            showProject={!projectId}
          />
        ) : (
          <ConfigChangeGroup
            key={group.key}
            group={group}
            onDecided={setOpened}
            showProject={!projectId}
          />
        ),
      )}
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

/** Pending changes by project and target file, in first-seen (newest) order (AI-540). */
export function groupByFile(
  changes: readonly ConfigChange[],
): { key: string; file: string; changes: ConfigChange[] }[] {
  const groups = new Map<string, { key: string; file: string; changes: ConfigChange[] }>();
  for (const change of changes) {
    const key = `${change.projectId ?? ""}:${change.entityId}`;
    const group = groups.get(key) ?? { key, file: change.entityId, changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()];
}

type OnDecided = (result: ConfigDecisionResult | null) => void;

/** The PR the last accept opened (AI-540), or that its rules were already in the file. */
function OpenedPullRequest({ result }: { result: ConfigDecisionResult }) {
  const pr = result.pullRequest;
  const file = result.changes[0]?.entityId ?? "the file";
  if (!pr) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Accepted: {file} already has {result.changes.length === 1 ? "this rule" : "these rules"}, so
        no PR was needed.
      </p>
    );
  }
  return (
    <p role="status" className="rounded-md border border-border bg-muted p-2 text-sm">
      Opened{" "}
      <a
        href={pr.url}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium underline underline-offset-2"
      >
        PR #{pr.number}
      </a>{" "}
      adding {result.changes.length === 1 ? "the rule" : `${result.changes.length} rules`} to {file}
      . Review and merge it on GitHub: {file} is a kept path, so it never merges on its own.
      {result.failed.length > 0 && ` ${failedText(result.failed.length)}`}
    </p>
  );
}

/** AI-540: proposals whose mark failed after the PR opened: their rules are already in it. */
function failedText(n: number): string {
  return n === 1
    ? "1 proposal couldn't be marked accepted and stays pending; its rule is in this PR, so reject it rather than accept it again."
    : `${n} proposals couldn't be marked accepted and stay pending; their rules are in this PR, so reject them rather than accept them again.`;
}

function DecideButtons({
  ids,
  all,
  onDecided,
}: {
  ids: string[];
  all: boolean;
  onDecided: OnDecided;
}) {
  const decide = useDecideConfigChange();
  return (
    <div className="flex items-center gap-2">
      {(["accept", "reject"] as const).map((decision) => (
        <button
          key={decision}
          type="button"
          className={button}
          disabled={decide.isPending}
          onClick={() =>
            decide.mutate(
              { ids, decision },
              { onSuccess: (result) => onDecided(decision === "accept" ? result : null) },
            )
          }
        >
          {decision === "accept" ? "Accept" : "Reject"}
          {all ? " all" : ""}
        </button>
      ))}
      {decide.isPending && <span className="text-xs text-muted-foreground">Working…</span>}
      {decide.error && <span className="text-destructive">{errorText(decide.error)}</span>}
    </div>
  );
}

/** The project a change belongs to, as a link to that project's inbox (AI-561). */
function ProjectBadge({ projectId }: { projectId: string | null }) {
  const project = useProjects().data?.find((p) => p.id === projectId);
  if (!projectId) return null;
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

/** Several changes to one file (AI-540): one card, Accept all opens one PR. */
function ConfigChangeGroup({
  group,
  onDecided,
  showProject,
}: {
  group: { file: string; changes: ConfigChange[] };
  onDecided: OnDecided;
  showProject: boolean;
}) {
  return (
    <section
      aria-label={`Config changes for ${group.file}`}
      className="space-y-2 rounded-md border border-border p-3 text-sm"
    >
      <p className="font-medium">
        {showProject && <ProjectBadge projectId={group.changes[0]?.projectId ?? null} />}
        {group.file}{" "}
        <span className="font-normal text-muted-foreground">
          {group.changes.length} proposed rules. Accept all opens one PR adding every rule.
        </span>
      </p>
      <DecideButtons ids={group.changes.map((c) => c.id)} all onDecided={onDecided} />
      {group.changes.map((c) => (
        <ConfigChangeCard key={c.id} change={c} onDecided={onDecided} />
      ))}
    </section>
  );
}

function ConfigChangeCard({
  change,
  onDecided,
  showProject = false,
}: {
  change: ConfigChange;
  onDecided: OnDecided;
  showProject?: boolean;
}) {
  const diff = ConfigProposalDiff.safeParse(change.diff);
  const label = `Config change for ${change.entityId}`;
  return (
    <article aria-label={label} className="space-y-2 rounded-md border border-border p-3 text-sm">
      <p className="font-medium">
        {showProject && <ProjectBadge projectId={change.projectId} />}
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
            Accept opens a PR adding this rule to {diff.data.file} (reviewer examples stay out); you
            merge it.
          </p>
        </>
      )}
      <DecideButtons ids={[change.id]} all={false} onDecided={onDecided} />
    </article>
  );
}
