import { useState } from "react";
import type { DeployKind, EnvironmentPolicy, ReleaseRequest } from "@andy/contracts";
import { promoteSource, type ReleaseCandidate } from "@andy/domain";
import { Button } from "@/components/ui/button";
import { ActionButton } from "@/components/ui/action-button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorText } from "@/lib/api";
import { usePromote, useReleaseRequests, useReleaseTargets } from "@/lib/release-queries";

/**
 * Promote on the Releases page (AI-199: M6.12, ADR-0160): the button opens a confirm step naming
 * what will serve afterwards; confirming records a release request and starts the project's
 * release.yml. The same rules as the API decide the source (`@andy/domain`), so the dialog names
 * what the server will ship. Below it, the last few promote and rollback requests with their
 * status. Rollback is per release, on its row (AI-550: `EnvironmentReleases`).
 */

interface Action {
  digest: string;
  text: string;
}

const short = (digest: string) => digest.slice(0, 19);

function promoteAction(dev: readonly ReleaseCandidate[]): Action | string {
  const source = promoteSource(dev, undefined);
  if (typeof source === "string") return source;
  return {
    digest: source.imageDigest,
    text: `prod will serve ${short(source.imageDigest)} (commit ${source.gitSha.slice(0, 7)}), promoted from dev.`,
  };
}

const STATUS_TEXT: Record<ReleaseRequest["status"], string> = {
  requested: "requested",
  dispatch_failed: "not started",
  dispatched: "waiting for the workflow",
  started: "running",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
  ended_unreported: "ended without a result",
};

export function ReleaseActions({
  projectId,
  deployKind,
  environments,
}: {
  projectId: string;
  deployKind: DeployKind;
  environments: EnvironmentPolicy;
}) {
  if (deployKind === "none") {
    return (
      <p className="text-sm text-muted-foreground">
        This project does not deploy (deploy kind none), so it has no promote or rollback.
      </p>
    );
  }
  if (deployKind === "own-workflow") {
    return (
      <p className="text-sm text-muted-foreground">
        This project deploys with its own workflow. The platform doesn't know which image each
        deploy shipped, so it can't promote or roll back.
      </p>
    );
  }
  return <Actions projectId={projectId} withDev={environments === "dev-and-prod"} />;
}

function Actions({ projectId, withDev }: { projectId: string; withDev: boolean }) {
  const targets = useReleaseTargets(projectId, withDev);
  const requests = useReleaseRequests(projectId);
  const promote = usePromote(projectId);
  const [open, setOpen] = useState<Action | null>(null);

  const action = withDev ? promoteAction(targets.data?.dev ?? []) : null;
  const line = promote.error
    ? `Not started: ${errorText(promote.error)}`
    : promote.data
      ? `Requested: ${promote.data.summary.replace(/\.$/, "")}. release.yml is running.`
      : null;

  return (
    <section aria-label="Release actions" className="grid gap-2">
      {action !== null && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            disabled={targets.isLoading || promote.isPending || typeof action === "string"}
            title={typeof action === "string" ? action : undefined}
            onClick={() => typeof action !== "string" && setOpen(action)}
            className="max-sm:min-h-11 max-sm:w-full"
          >
            Promote to prod
          </Button>
        </div>
      )}
      {targets.isError && (
        <p className="text-sm text-muted-foreground">
          Couldn't read deployments: {errorText(targets.error)}
        </p>
      )}
      {line && (
        <p role="status" className="text-sm text-muted-foreground">
          {line}
        </p>
      )}
      {requests.data && requests.data.length > 0 && (
        <ul aria-label="Release requests" className="grid gap-1 text-sm text-muted-foreground">
          {requests.data.map((r) => (
            <li key={r.id}>
              {r.action === "promote" ? "Promote" : "Rollback"} {r.environment} →{" "}
              {r.action === "promote" ? short(r.digest) : r.revision}: {STATUS_TEXT[r.status]}
              {r.error ? ` · ${r.error}` : ""}
              {r.runUrl && (
                <>
                  {" · "}
                  <a href={r.runUrl} target="_blank" rel="noreferrer" className="underline">
                    run
                  </a>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <PromoteDialog open={open} onClose={() => setOpen(null)} promote={promote} />
    </section>
  );
}

/** Confirms a promote; it closes once the write settles, and the line above says how it went. */
function PromoteDialog({
  open,
  onClose,
  promote,
}: {
  open: Action | null;
  onClose: () => void;
  promote: ReturnType<typeof usePromote>;
}) {
  return (
    <Dialog open={open !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Promote to prod?</DialogTitle>
          <DialogDescription>
            {open?.text} This starts release.yml in the project's repo and changes live traffic.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          {/* The dialog closes once the write settles; the line above says how it went. */}
          <ActionButton
            mutation={promote}
            variables={{ digest: open?.digest ?? "" }}
            pending="Promoting…"
            done={false}
            showError={false}
            onDone={onClose}
            onFailed={onClose}
            disabled={!open}
          >
            Promote
          </ActionButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
