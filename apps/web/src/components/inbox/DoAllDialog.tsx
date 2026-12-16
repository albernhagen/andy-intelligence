import { useState } from "react";
import type { AutopilotSubject, DoAllCluster, DoAllResult, DoAllRow } from "@andy/contracts";
import { DO_ALL_LABELS } from "@andy/domain";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorText } from "@/lib/api";
import { useDoAllPreview, useDoAllRun, useUndoDoAll } from "@/lib/queries";
import { cn } from "@/lib/utils";

/** A ticket's subject title is `KEY: title`: the key is a link. */
const KEYED = /^([A-Z][A-Z0-9]{0,9}-\d+): (.*)$/s;

function Subject({ projectId, subject }: { projectId: string; subject: AutopilotSubject }) {
  const keyed = subject.type === "ticket" ? KEYED.exec(subject.title) : null;
  const [, key, title] = keyed ?? [];
  if (!key) return <span className="font-medium">{subject.title}</span>;
  return <TicketKey ticketKey={key} projectId={projectId} title={title ?? null} />;
}

const OUTCOME_TEXT: Record<DoAllResult["outcome"], string> = {
  done: "Done",
  skipped: "Left for you",
  failed: "Failed",
};

/**
 * Do all on a routine Needs-you group (AI-925, ADR-0317). Opens on the list of rows it covers and
 * what happens to each (the rule Autopilot uses for it; a row it leaves says why), runs only
 * those on confirm, then shows each row's result with Undo where it was done. At most 20 rows a
 * click; the rest wait for the next one.
 */
export function DoAllDialog({
  cluster,
  projectId,
  onClose,
}: {
  cluster: DoAllCluster | null;
  projectId: string | null;
  onClose: () => void;
}) {
  const preview = useDoAllPreview(cluster, projectId);
  const run = useDoAllRun();
  const undo = useUndoDoAll();
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set());
  const label = cluster ? DO_ALL_LABELS[cluster] : "";
  const rows: DoAllRow[] = preview.data?.rows ?? [];
  const acting = rows.filter((r) => r.act);
  const results = run.data?.results ?? null;

  const close = () => {
    run.reset();
    undo.reset();
    setUndone(new Set());
    onClose();
  };

  return (
    <Dialog open={cluster !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Do all: {label}</DialogTitle>
          <DialogDescription>
            {results
              ? "What happened to each row. Undo puts a row back in Needs-you."
              : "Each row runs Autopilot's rule for it, as if Autopilot were on, and is logged in Settings → Automation with Undo. Rows the rule leaves stay in Needs-you."}
          </DialogDescription>
        </DialogHeader>
        {preview.error && (
          <QueryError
            error={preview.error}
            what="the rows Do all covers"
            onRetry={() => void preview.refetch()}
          />
        )}
        {preview.isPending && cluster && (
          <p className="text-sm text-muted-foreground">Reading the rows…</p>
        )}
        {!results && preview.data && (
          <>
            {rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing in this group now.</p>
            ) : (
              <ul
                aria-label="Rows Do all covers"
                className="max-h-[50vh] divide-y divide-border overflow-y-auto rounded-md border border-border text-sm"
              >
                {rows.map((r) => (
                  <li key={r.subject.id} className="space-y-0.5 px-3 py-2">
                    <p className={cn(!r.act && "text-muted-foreground")}>
                      <span className="mr-1 text-xs font-medium">
                        {r.act ? label : "Left for you"}
                      </span>
                      <Subject projectId={r.projectId} subject={r.subject} />
                    </p>
                    <p className="text-xs text-muted-foreground">{r.text}</p>
                  </li>
                ))}
              </ul>
            )}
            {preview.data.more > 0 && (
              <p className="text-xs text-muted-foreground">
                {preview.data.more} more in this group wait for the next Do all.
              </p>
            )}
          </>
        )}
        {results && (
          <ul
            aria-label="Do all results"
            className="max-h-[50vh] divide-y divide-border overflow-y-auto rounded-md border border-border text-sm"
          >
            {results.map((r) => {
              const isUndone = r.actionId !== null && undone.has(r.actionId);
              return (
                <li key={r.subject.id} className="flex items-start gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p>
                      <span
                        className={cn(
                          "mr-1 text-xs font-medium",
                          r.outcome === "failed" && "text-destructive",
                          r.outcome === "skipped" && "text-muted-foreground",
                        )}
                      >
                        {isUndone ? "Undone" : OUTCOME_TEXT[r.outcome]}
                      </span>
                      <Subject projectId={r.projectId} subject={r.subject} />
                    </p>
                    <p className="text-xs text-muted-foreground">{r.text}</p>
                  </div>
                  {r.actionId && !isUndone && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={undo.isPending}
                      onClick={() => {
                        const actionId = r.actionId;
                        if (!actionId) return;
                        undo.mutate(
                          { projectId: r.projectId, actionId },
                          { onSuccess: () => setUndone((s) => new Set([...s, actionId])) },
                        );
                      }}
                    >
                      Undo
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {run.error && <p className="text-sm text-destructive">{errorText(run.error)}</p>}
        {undo.error && <p className="text-sm text-destructive">{errorText(undo.error)}</p>}
        <DialogFooter>
          {results ? (
            <Button onClick={close}>Close</Button>
          ) : (
            <>
              <Button variant="outline" onClick={close}>
                Cancel
              </Button>
              <Button
                disabled={acting.length === 0 || run.isPending || !cluster}
                onClick={() =>
                  cluster &&
                  run.mutate({ cluster, projectId, ids: acting.map((r) => r.subject.id) })
                }
              >
                {run.isPending ? "Running…" : `${label}: ${acting.length}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
