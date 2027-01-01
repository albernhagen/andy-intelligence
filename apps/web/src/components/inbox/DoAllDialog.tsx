import { useState, type ReactNode } from "react";
import { InlineMarkdown } from "@/components/Markdown";
import {
  DoAllSection,
  type AutopilotSubject,
  type DoAllCluster,
  type DoAllPreview,
  type DoAllResult,
  type WaitingMerge,
} from "@andy/contracts";
import {
  doAllLabel,
  isReadyMerge,
  NEEDS_YOU_GROUPS,
  TAKE_RECOMMENDED_INBOX_LABEL,
  TAKE_RECOMMENDED_LABEL,
} from "@andy/domain";
import { QueryError } from "@/components/Status";
import { TicketKey } from "@/components/TicketKey";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ActionButton } from "@/components/ui/action-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useDoAllPreview, useDoAllRun, useUndoDoAll, type DoAllScope } from "@/lib/queries";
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

type PreviewRow = DoAllPreview["rows"][number];

function PreviewItem({
  row: r,
  verb,
  unticked,
  onTick,
}: {
  row: PreviewRow;
  verb: string;
  unticked: ReadonlySet<string>;
  onTick: (id: string, ticked: boolean) => void;
}) {
  return (
    <li className="flex items-start gap-2 px-3 py-2">
      {r.act && (
        <Checkbox
          aria-label={`Run on ${r.subject.title}`}
          className="mt-0.5"
          checked={!unticked.has(r.subject.id)}
          onCheckedChange={(v) => onTick(r.subject.id, v === true)}
        />
      )}
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className={cn(!r.act && "text-muted-foreground")}>
          <span className="mr-1 text-xs font-medium">{r.act ? verb : "Left for you"}</span>
          <Subject projectId={r.projectId} subject={r.subject} />
        </p>
        <p className="text-xs text-muted-foreground">
          <InlineMarkdown>{r.text}</InlineMarkdown>
        </p>
      </div>
    </li>
  );
}

const SECTION_TITLE = new Map<string, string>(NEEDS_YOU_GROUPS.map((g) => [g.id, g.title]));

/** AI-1223: the whole inbox's rows under their section's heading, in the inbox's order. */
function bySection(rows: readonly PreviewRow[]): { title: string; rows: PreviewRow[] }[] {
  const out = new Map<string, PreviewRow[]>();
  for (const s of DoAllSection.options) out.set(s, []);
  for (const r of rows) out.get(r.section ?? "")?.push(r);
  return [...out]
    .filter(([, rs]) => rs.length > 0)
    .map(([s, rs]) => ({ title: SECTION_TITLE.get(s) ?? s, rows: rs }));
}

/**
 * The rows before anything runs. AI-1222: each acting row has a tick box; an unticked row doesn't
 * run. A section's row says its own group's action. AI-1223: the whole inbox's rows are listed
 * under their section's heading.
 */
function PreviewList({
  preview,
  verbOf,
  unticked,
  onTick,
}: {
  preview: DoAllPreview;
  verbOf: (row: PreviewRow) => string;
  unticked: ReadonlySet<string>;
  onTick: (id: string, ticked: boolean) => void;
}) {
  const where = preview.inbox ? "inbox" : preview.section ? "section" : "group";
  const item = (r: PreviewRow) => (
    <PreviewItem key={r.subject.id} row={r} verb={verbOf(r)} unticked={unticked} onTick={onTick} />
  );
  return (
    <>
      {preview.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing in this {where} now.</p>
      ) : preview.inbox ? (
        <div className="max-h-[50vh] space-y-3 overflow-y-auto">
          {bySection(preview.rows).map((g) => (
            <section key={g.title} aria-label={g.title} className="space-y-1">
              <h3 className="heading-group">{g.title}</h3>
              <ul className={LIST_CLASS}>{g.rows.map(item)}</ul>
            </section>
          ))}
        </div>
      ) : (
        <ul aria-label="Rows Do all covers" className={LIST_CLASS}>
          {preview.rows.map(item)}
        </ul>
      )}
      {preview.more > 0 && (
        <p className="text-xs text-muted-foreground">
          {preview.more} more in this {where} wait for the next run.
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
// AI-1053: Take recommended on questions answers each as Andy's own answer.
const QUESTIONS_PREVIEW_TEXT =
  "Answers each question with its recommended option, as your answer, logged in Settings → Automation with Undo. A question answered or changed since this list is skipped.";
const QUESTIONS_RESULTS_TEXT =
  "What happened to each question. Undo opens it again, until its ticket starts building.";

// AI-1222: one section's groups at once, each row by its own group's rule.
const SECTION_PREVIEW_TEXT =
  "Each ticked row takes its recommended action, by the same rule as its group's Do all, logged in Settings → Automation with Undo where it has one. Untick a row to leave it. Rows left for you say why.";
const SECTION_RESULTS_TEXT =
  "What happened to each row. A row that changed since the list was shown is skipped. Undo puts a row back in Needs-you.";
// AI-1223: every section at once, merges in queue order.
const INBOX_PREVIEW_TEXT =
  "Each ticked row takes its recommended action, by the same rule as its section's button, logged in Settings → Automation with Undo where it has one. PRs merge in the order listed. Untick a row to leave it. Rows left for you say why.";
const RUNNING_TEXT =
  "Running. You can close this and keep working: the rows still run, and the inbox updates when they finish.";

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
  scope,
  projectId,
  acting,
  run,
  label,
}: {
  scope: DoAllScope;
  projectId: string | null;
  acting: DoAllPreview["rows"];
  run: ReturnType<typeof useDoAllRun>;
  label: string;
}) {
  const pins: Record<string, string> = {};
  const clusters: Record<string, DoAllCluster> = {};
  for (const r of acting) {
    if (r.pin) pins[r.subject.id] = r.pin;
    if (r.cluster) clusters[r.subject.id] = r.cluster;
  }
  const ids = acting.map((r) => r.subject.id);
  return (
    <ActionButton
      mutation={run}
      variables={{
        ...scope,
        projectId,
        ids,
        ...(Object.keys(pins).length ? { pins } : {}),
        ...("cluster" in scope ? {} : { clusters }),
      }}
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

/** The run button's words: the group's action, or the section's or inbox's. */
const labelOf = (scope: DoAllScope | null) =>
  !scope ? "" : "cluster" in scope ? doAllLabel(scope.cluster) : TAKE_RECOMMENDED_LABEL;

/** The line under the title, for a group, a section or the inbox, before and after the run. */
const textOf = (scope: DoAllScope | null, hasResults: boolean) =>
  scope && !("cluster" in scope)
    ? hasResults
      ? SECTION_RESULTS_TEXT
      : "inbox" in scope
        ? INBOX_PREVIEW_TEXT
        : SECTION_PREVIEW_TEXT
    : descriptionOf(scope?.cluster ?? null, hasResults);

/** The dialog's title: the group's, a section's, or the whole inbox's. */
const dialogTitleOf = (scope: DoAllScope | null) =>
  !scope
    ? ""
    : "inbox" in scope
      ? TAKE_RECOMMENDED_INBOX_LABEL
      : "section" in scope
        ? TAKE_RECOMMENDED_LABEL
        : titleOf(scope.cluster);

const scopeOf = (
  cluster: DoAllCluster | null,
  section: DoAllSection | null,
  inbox: boolean,
): DoAllScope | null =>
  inbox ? { inbox: true } : section ? { section } : cluster ? { cluster } : null;

/** The preview's acting rows Andy left ticked. */
const ticked = (preview: DoAllPreview | undefined, unticked: ReadonlySet<string>) =>
  (preview?.rows ?? []).filter((r) => r.act && !unticked.has(r.subject.id));

/** The set with `id` in it (`on`) or out of it. */
function toggled(set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

/**
 * Do all on a routine Needs-you group (AI-925, ADR-0317), or Take recommended actions on a whole
 * inbox section (AI-1222), or on every section at once (AI-1223, `inbox`). Opens on the list of rows it covers and what happens to each (the rule
 * Autopilot uses for it; a row it leaves says why), runs only the ticked ones on confirm, then
 * shows each row's result with Undo where it was done. At most 20 rows a click; the rest wait for
 * the next one. Closing while it runs leaves the run going; the inbox refreshes when it ends.
 */
export function DoAllDialog({
  cluster = null,
  section = null,
  inbox = false,
  projectId,
  onClose,
}: {
  cluster?: DoAllCluster | null;
  section?: DoAllSection | null;
  inbox?: boolean;
  projectId: string | null;
  onClose: () => void;
}) {
  const scope = scopeOf(cluster, section, inbox);
  const preview = useDoAllPreview(scope, projectId);
  const run = useDoAllRun();
  const undo = useUndoDoAll();
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set());
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const label = labelOf(scope);
  const acting = ticked(preview.data, unticked);
  const results = run.data?.results ?? null;
  const verbOf = (r: PreviewRow) => rowVerbOf(r.cluster ?? cluster);
  const tick = (id: string, ticked: boolean) => setUnticked((s) => toggled(s, id, !ticked));

  const close = () => {
    run.reset();
    undo.reset();
    setUndone(new Set());
    setUnticked(new Set());
    onClose();
  };

  return (
    <Dialog open={scope !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{dialogTitleOf(scope)}</DialogTitle>
          <DialogDescription>
            {run.isPending ? RUNNING_TEXT : textOf(scope, results !== null)}
          </DialogDescription>
        </DialogHeader>
        {preview.error && (
          <QueryError
            error={preview.error}
            what="the rows Do all covers"
            onRetry={() => void preview.refetch()}
          />
        )}
        {preview.isPending && scope && (
          <p className="text-sm text-muted-foreground">Reading the rows…</p>
        )}
        {!results && preview.data && (
          <PreviewList preview={preview.data} verbOf={verbOf} unticked={unticked} onTick={tick} />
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
            scope && (
              <RunButton
                scope={scope}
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
  merges: listed,
  projectId,
}: {
  merges: readonly WaitingMerge[];
  projectId?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  // AI-1578: a PR being updated from main is listed, but Merge all leaves it out.
  const merges = listed.filter(isReadyMerge);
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
