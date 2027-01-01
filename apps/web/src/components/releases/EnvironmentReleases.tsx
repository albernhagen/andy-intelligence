import { useState } from "react";
import type { ReleaseListItem } from "@andy/contracts";
import { rollbackTarget } from "@andy/domain";
import { ListSkeleton } from "@/components/PageSkeleton";
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { errorText } from "@/lib/api";
import { ActionButton } from "@/components/ui/action-button";
import { useReleases, type useRollback } from "@/lib/release-queries";
import { DeploymentRow } from "./DeploymentRow";

/** Set-up steps for a project's environments, linked when there is nothing to list. */
export const DEPLOY_RUNBOOK =
  "https://github.com/albernhagen/andy-intelligence/blob/main/docs/runbooks/project-env.md";

/**
 * The deployment serving an environment now: the newest succeeded one with a revision, or recorded
 * from a run of the project's own workflow, which names none (no image digest, ADR-0763). The same
 * rule `rollbackTarget` reads (`@andy/domain`). Null when none has succeeded.
 */
export function liveDeploymentId(items: readonly ReleaseListItem[]): string | null {
  const live = items.find(
    ({ deployment: d }) =>
      d.status === "succeeded" && (d.revision !== null || d.imageDigest === null),
  );
  return live?.deployment.id ?? null;
}

/** The page's one rollback write: the cap is per project, so every column shares its state. */
export type RollbackWrite = ReturnType<typeof useRollback>;

/** The page's line for the last rollback asked from a column, or null. */
export function rollbackLine(rollback: RollbackWrite): string | null {
  if (rollback.error) return `Rollback not started: ${errorText(rollback.error)}`;
  if (rollback.data)
    return `Requested: ${rollback.data.summary.replace(/\.$/, "")}. release.yml is running.`;
  return null;
}

interface RollbackAsk {
  revision: string;
  text: string;
}

/**
 * One environment's column on the Releases page (AI-189: M6.10): its deployments, newest first,
 * the live one marked. Rollback is per release (AI-550): a succeeded release other than the live
 * one offers Roll back to this, which asks before it starts the project's release.yml (AI-199).
 */
export function EnvironmentReleases({
  projectId,
  environment,
  repo,
  rollback,
  ownWorkflow,
}: {
  projectId: string;
  environment: "prod" | "dev";
  repo: string | null;
  rollback: RollbackWrite;
  /** The project deploys with its own workflow, so no release offers a rollback (ADR-0763). */
  ownWorkflow: boolean;
}) {
  const releases = useReleases(projectId, environment);
  const [ask, setAsk] = useState<RollbackAsk | null>(null);

  const items = releases.data?.items ?? [];
  const deployments = items.map((i) => i.deployment);
  const live = liveDeploymentId(items);
  /** The confirm step for rolling back to `item`, or undefined when it can't be the target. */
  const offer = (item: ReleaseListItem) => {
    const d = item.deployment;
    if (ownWorkflow || d.id === live || d.status !== "succeeded" || !d.revision) return;
    const target = rollbackTarget(deployments, environment, d.revision);
    if (typeof target === "string") return;
    const shipped = item.tickets.map((t) => t.key).join(", ");
    return () =>
      setAsk({
        revision: d.revision ?? "",
        text: `${environment} will serve revision ${d.revision} (commit ${d.gitSha.slice(0, 7)})${shipped ? `, with ${shipped},` : ""} again.`,
      });
  };

  return (
    <section aria-label={environment} className="min-w-0 space-y-2">
      <h3 className="heading-section">{environment}</h3>
      {releases.isPending ? (
        <ListSkeleton />
      ) : releases.isError ? (
        <QueryError
          error={releases.error}
          what={`${environment} deployments`}
          onRetry={() => void releases.refetch()}
        />
      ) : items.length === 0 ? (
        <EmptyState
          title={`No deployments to ${environment} yet.`}
          description={
            ownWorkflow
              ? "A deployment shows here once a run of the project's own workflow ends."
              : "A deployment shows here once the project's deploy workflow reports one."
          }
          action={ownWorkflow ? undefined : <RunbookLink />}
        />
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <DeploymentRow
              key={item.deployment.id}
              item={item}
              projectId={projectId}
              repo={repo}
              live={item.deployment.id === live}
              onRollback={offer(item)}
              rollbackPending={rollback.isPending}
            />
          ))}
        </ul>
      )}
      <Dialog open={ask !== null} onOpenChange={(o) => !o && setAsk(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Roll back {environment}?</DialogTitle>
            <DialogDescription>
              {ask?.text} This starts release.yml in the project's repo and changes live traffic.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            {/* The dialog closes once the write settles; the page's line says how it went. */}
            <ActionButton
              mutation={rollback}
              variables={{ environment, revision: ask?.revision ?? "" }}
              pending="Rolling back…"
              done={false}
              showError={false}
              onDone={() => setAsk(null)}
              onFailed={() => setAsk(null)}
              disabled={!ask}
            >
              Roll back
            </ActionButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

export function RunbookLink() {
  return (
    <a
      href={DEPLOY_RUNBOOK}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center text-sm underline underline-offset-2 max-sm:min-h-11"
    >
      Deploy runbook
    </a>
  );
}
