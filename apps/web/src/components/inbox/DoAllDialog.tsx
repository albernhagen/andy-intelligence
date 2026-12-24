import { useState, type ReactNode } from "react";
import { InlineMarkdown } from "@/components/Markdown";
import type { AutopilotSubject, DoAllCluster, DoAllPreview, DoAllResult } from "@andy/contracts";
import { doAllLabel } from "@andy/domain";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { Button } from "@/components/ui/button";
import { ActionButton } from "@/components/ui/action-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDoAllPreview, useDoAllRun, useUndoDoAll } from "@/lib/queries";
import { cn } from "@/lib/utils";

/** A ticket's subject title is `KEY: title`: the key is a link. */
const KEYED = /^([A-Z][A-Z0-9]{0,9}-\d+): (.*)$/s;

function Subject({ projectId, subject }: { projectId: string; subject: AutopilotSubject }) {
  // AI-1053: a question's title is `KEY: question`, so its key links to its ticket too.
  const keyed =
    subject.type === "ticket" || subject.type === "question" ? KEYED.exec(subject.title) : null;
  const [, key, title] = keyed ?? [];
  if (!key) return <span className="font-medium">{subject.title}</span>;
  return <TicketKey ticketKey={key} projectId={projectId} title={title ?? null} />;
}

const OUTCOME_TEXT: Record<DoAllResult["outcome"], string> = {
  done: "Done",
  skipped: "Left for you",
  failed: "Failed",
};

const LIST_CLASS =
  "max-h-[50vh] divide-y divide-border overflow-y-auto rounded-md border border-border text-sm";

function PreviewList({ preview, label }: { preview: DoAllPreview; label: string }) {
  return (
    <>
      {preview.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing in this group now.</p>
      ) : (
        <ul aria-label="Rows Do all covers" className={LIST_CLASS}>
          {preview.rows.map((r) => (
            <li key={r.subject.id} className="space-y-0.5 px-3 py-2">
              <p className={cn(!r.act && "text-muted-foreground")}>
                <span className="mr-1 text-xs font-medium">{r.act ? label : "Left for you"}</span>
                <Subject projectId={r.projectId} subject={r.subject} />
              </p>
              <p className="text-xs text-muted-foreground">
                <InlineMarkdown>{r.text}</InlineMarkdown>
              </p>
            </li>
          ))}
        </ul>
      )}
      {preview.more > 0 && (
        <p className="text-xs text-muted-foreground">
          {preview.more} more in this group wait for the next Do all.
        </p>
      )}
    </>
  );
}

function ResultRow({
  result: r,
  undone,
  undo,
  onUndone,
}: {
  result: DoAllResult;
  undone: boolean;
  undo: ReturnType<typeof useUndoDoAll>;
  onUndone: (actionId: string) => void;
}) {
  return (
    <li className="flex items-start gap-2 px-3 py-2">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p>
          <span
            className={cn(
              "mr-1 text-xs font-medium",
              r.outcome === "failed" && "text-destructive",
              r.outcome === "skipped" && "text-muted-foreground",
            )}
          >
            {undone ? "Undone" : OUTCOME_TEXT[r.outcome]}
          </span>
          <Subject projectId={r.projectId} subject={r.subject} />
        </p>
        <p className="text-xs text-muted-foreground">
          <InlineMarkdown>{r.text}</InlineMarkdown>
        </p>
      </div>
      {r.actionId && !undone && (
        <UndoButton projectId={r.projectId} actionId={r.actionId} undo={undo} onUndone={onUndone} />
      )}
    </li>
  );
}

/** A done row's Undo: the row's label turns to Undone; a refusal shows beside the button. */
function UndoButton({
  projectId,
  actionId,
  undo,
  onUndone,
}: {
  projectId: string;
  actionId: string;
  undo: ReturnType<typeof useUndoDoAll>;
  onUndone: (actionId: string) => void;
}) {
  return (
    <span className="flex flex-col items-end gap-1">
      <ActionButton
        mutation={undo}
        variables={{ projectId, actionId }}
        pending="Undoing…"
        done={false}
        onDone={() => onUndone(actionId)}
        variant="outline"
        size="sm"
      >
        Undo
      </ActionButton>
    </span>
  );
}

const PREVIEW_TEXT =
  "Each row runs Autopilot's rule for it, as if Autopilot were on, and is logged in Settings → Automation with Undo. Rows the rule leaves stay in Needs-you.";
const RESULTS_TEXT = "What happened to each row. Undo puts a row back in Needs-you.";
// AI-979: Merge all merges in the order listed and skips any PR no longer green or conflict-free.
const MERGE_PREVIEW_TEXT =
  "Merges each PR in the order listed, through the merge queue. A PR that is no longer green or conflict-free when its turn comes is skipped, and the rest still merge.";
const MERGE_RESULTS_TEXT = "What happened to each PR. A skipped PR says why; it stays in To merge.";
// AI-1053: Apply recommended on questions answers each as Andy's own answer.
const QUESTIONS_PREVIEW_TEXT =
  "Answers each question with its recommended option, as your answer, logged in Settings → Automation with Undo. A question answered or changed since this list is skipped.";
const QUESTIONS_RESULTS_TEXT =
  "What happened to each question. Undo opens it again, until its ticket starts building.";

/** The dialog's title, and the word on each row it will act on. */
const titleOf = (cluster: DoAllCluster | null) =>
  cluster === "merge" || cluster === "questions"
    ? doAllLabel(cluster)
    : `Do all: ${cluster ? doAllLabel(cluster) : ""}`;
const rowVerbOf = (cluster: DoAllCluster | null) =>
  cluster === "merge"
    ? "Merge"
    : cluster === "questions"
      ? "Answer"
      : cluster
        ? doAllLabel(cluster)
        : "";

/** The dialog's line under its title: the preview's, then the results'. */
const descriptionOf = (cluster: DoAllCluster | null, hasResults: boolean) =>
  cluster === "merge"
    ? hasResults
      ? MERGE_RESULTS_TEXT
      : MERGE_PREVIEW_TEXT
    : cluster === "questions"
      ? hasResults
        ? QUESTIONS_RESULTS_TEXT
        : QUESTIONS_PREVIEW_TEXT
      : hasResults
        ? RESULTS_TEXT
        : PREVIEW_TEXT;

/** Runs the group's acting rows (AI-1128: through the shared button, with pending and error). */
function RunButton({
  cluster,
  projectId,
  acting,
  run,
  label,
}: {
  cluster: DoAllCluster;
  projectId: string | null;
  acting: DoAllPreview["rows"];
  run: ReturnType<typeof useDoAllRun>;
  label: string;
}) {
  const pins: Record<string, string> = {};
  for (const r of acting) if (r.pin) pins[r.subject.id] = r.pin;
  const ids = acting.map((r) => r.subject.id);
  return (
    <ActionButton
      mutation={run}
      variables={
        Object.keys(pins).length ? { cluster, projectId, ids, pins } : { cluster, projectId, ids }
      }
      disabled={ids.length === 0 || !label}
      pending="Running…"
      done={false}
    >
      {`${label}: ${ids.length}`}
    </ActionButton>
  );
}

function Footer({
  done,
  onClose,
  start,
}: {
  done: boolean;
  onClose: () => void;
  /** The button that runs the group, with its pending state and error. */
  start: ReactNode;
}) {
  return (
    <DialogFooter>
      {done ? (
        <Button onClick={onClose}>Close</Button>
      ) : (
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {start}
        </>
      )}
    </DialogFooter>
  );
}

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
  const label = cluster ? doAllLabel(cluster) : "";
  const acting = (preview.data?.rows ?? []).filter((r) => r.act);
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
          <DialogTitle>{titleOf(cluster)}</DialogTitle>
          <DialogDescription>{descriptionOf(cluster, results !== null)}</DialogDescription>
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
          <PreviewList preview={preview.data} label={rowVerbOf(cluster)} />
        )}
        {results && (
          <ul aria-label="Do all results" className={LIST_CLASS}>
            {results.map((r) => (
              <ResultRow
                key={r.subject.id}
                result={r}
                undone={r.actionId !== null && undone.has(r.actionId)}
                undo={undo}
                onUndone={(id) => setUndone((s) => new Set([...s, id]))}
              />
            ))}
          </ul>
        )}
        <Footer
          done={results !== null}
          onClose={close}
          start={
            cluster && (
              <RunButton
                cluster={cluster}
                projectId={projectId}
                acting={acting}
                run={run}
                label={label}
              />
            )
          }
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * Merge all (AI-979): shown over To merge when two or more PRs wait. It opens the merge group's
 * list in this dialog, which merges them in order and says which it skipped.
 */
export function MergeAllButton({
  merges,
  projectId,
}: {
  merges: readonly unknown[];
  projectId?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  if (merges.length < 2) return null;
  return (
    <div className="px-2">
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Merge all {merges.length}
      </Button>
      {open && (
        <DoAllDialog cluster="merge" projectId={projectId ?? null} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
