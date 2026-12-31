import { useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import {
  SECTION_EDIT_MAX_CHARS,
  type DocsPullRequest,
  type FirstFillView,
  type SectionConfirmation,
  type SectionEntry,
  type SectionId,
  type SectionView,
} from "@andy/contracts";
import { isAutopilotDocsBranch } from "@andy/domain";
import { AskForChanges } from "@/components/AskForChanges";
import { MarkdownTextarea } from "@/components/MarkdownTextarea";
import { Markdown, safeUrl } from "@/components/Markdown";
import { PageHeader } from "@/components/PageHeader";
import { ListSkeleton } from "@/components/PageSkeleton";
import {
  DocSection,
  FoldButton,
  FoldableText,
  ReadingLayout,
  useFold,
  type OutlineGroup,
} from "@/components/ReadingLayout";
import { FeatureList, GlossaryList } from "@/components/SectionDocs";
import { QueryError } from "@/components/Status";
import { PendingChange } from "@/components/SectionDiff";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import {
  fileUrl,
  sectionUrl,
  useSectionChanges,
  useSections,
  useStartFirstFill,
} from "@/lib/doc-page-queries";
import { dateOnly } from "@/lib/format";
import { showsError } from "@/lib/live";
import { useWhatChanged } from "@/lib/queries";
import {
  LOOK_BACK_MAX_DAYS,
  after,
  changedSections,
  defaultSince,
  lastLooked,
  markSectionSeen,
  sectionSeen,
  unreadLine,
} from "@/lib/what-changed";
import { WHAT_CHANGED_ANCHOR } from "@/components/WhatChangedPanel";
import { DOC_COPY, DOC_PAGES, EMPTY_PROMPT, type DocPageKey } from "@/lib/product-pages";

/**
 * The Product and Architecture pages (AI-739, epic AI-737; AI-765 design) under
 * `/p/<project>/product` and `/p/<project>/architecture`: each section read from the project's
 * repo on its default branch (AI-738, ADR-0272: the repo is the truth), on the reading layout.
 * The sections agents read come first and the outline names them. Each section links its file
 * and says when it was last confirmed; an empty one says what will fill it; a folder lists its
 * files. AI-740: a file or heading section is edited in place; the saved text shows marked
 * pending, with Discard, until its docs PR merges; the page bar sends the pending changes as one
 * PR or links the open one. AI-741: the first-fill bar offers the agent task that drafts every
 * empty section, says while it runs, and why it failed with Start again. Section text is repo
 * content: rendered through the shared safe markdown renderer.
 */
export function ProductPage() {
  return <DocPage page="product" />;
}

export function ArchitecturePage() {
  return <DocPage page="architecture" />;
}

/** Fold a list past this many rows (AI-765 "Layout and buttons"); text folds by height. */
const FOLD_ROWS = 8;

function DocPage({ page }: { page: DocPageKey }) {
  // Annotated: the router's param types read as `any` inside pages it imports (see ReviewsPage).
  const { projectId = "" }: { projectId?: string } = useParams({ strict: false });
  const meta = DOC_PAGES[page];
  return (
    <section>
      <PageHeader title={meta.label} />
      <p className="mb-4 text-sm text-muted-foreground">{meta.summary}</p>
      <DocBody projectId={projectId} page={page} />
    </section>
  );
}

function DocBody({ projectId, page }: { projectId: string; page: DocPageKey }) {
  const read = useSections(projectId, page);
  // AI-784: sections changed since Andy last opened them, from the last 30 days' merges.
  const [now] = useState(() => Date.now());
  const [since] = useState(() => defaultSince(now, LOOK_BACK_MAX_DAYS));
  const [looked] = useState(() => lastLooked(projectId, now));
  const [seen, setSeen] = useState<Partial<Record<SectionId, string>>>({});
  const changes = useWhatChanged(projectId, since);
  const label = DOC_PAGES[page].label;
  if (read.isPending) return <ListSkeleton rows={6} />;
  if (showsError(read) || !read.data)
    return (
      <QueryError
        error={read.error}
        what={`the ${label} page`}
        onRetry={() => void read.refetch()}
      />
    );
  if (!read.data.readable)
    return <EmptyState title={DOC_COPY.unreadable(label)} description={read.data.problem} />;
  const { repo, defaultBranch, mapProblem } = read.data;
  const first = new Set<string>(DOC_PAGES[page].agentsRead);
  const sections = [
    ...read.data.sections.filter((s) => first.has(s.id)),
    ...read.data.sections.filter((s) => !first.has(s.id)),
  ];
  const outline: OutlineGroup[] = [
    {
      label: DOC_PAGES[page].agentsReadLabel,
      items: sections.filter((s) => first.has(s.id)).map(outlineItem),
    },
    {
      label: DOC_COPY.restOfPage,
      items: sections.filter((s) => !first.has(s.id)).map(outlineItem),
    },
  ].filter((g) => g.items.length > 0);
  const fileHref = (path: string) => fileUrl(repo, defaultBranch, path);
  const marks = changes.data
    ? changedSections(
        changes.data.changes,
        sections,
        (id) => seen[id] ?? sectionSeen(projectId, id),
        looked,
      )
    : new Map<SectionId, string>();
  const unread = changes.data
    ? {
        product: after(changes.data.changes.product, looked).length,
        tech: after(changes.data.changes.tech, looked).length,
      }
    : null;
  const open = (id: SectionId) => {
    const at = new Date().toISOString();
    markSectionSeen(projectId, id, at);
    setSeen((m) => ({ ...m, [id]: at }));
  };
  return (
    <ReadingLayout outline={outline}>
      {mapProblem && (
        <p className="rounded-md bg-attention/20 px-3 py-2 text-sm text-attention">
          {DOC_COPY.mapIgnored(mapProblem)}
        </p>
      )}
      <UnreadStrip projectId={projectId} changes={unread} />
      <FirstFillBar
        projectId={projectId}
        firstFill={read.data.firstFill}
        empty={read.data.draftable}
      />

      <ChangesBar
        projectId={projectId}
        pending={read.data.sections.filter((s) => s.pending).length}
        pullRequest={read.data.pullRequest}
        briefTrimmed={read.data.briefTrimmed ?? []}
      />
      {sections.map((s) => (
        <EditableSection
          key={s.id}
          projectId={projectId}
          section={s}
          meta={
            <SectionMeta
              section={s}
              href={sectionUrl(repo, defaultBranch, s.path)}
              branch={defaultBranch}
            />
          }
          fileHref={fileHref}
          changedAt={marks.get(s.id) ?? null}
          onOpen={() => open(s.id)}
        />
      ))}
      <AskForChanges projectId={projectId} />
    </ReadingLayout>
  );
}

/**
 * The first fill (AI-741): while its task runs, says so; failed, says why with Start again; with
 * empty sections and none running, offers to draft them. Nothing once every section has text.
 */
function FirstFillBar({
  projectId,
  firstFill,
  empty,
}: {
  projectId: string;
  firstFill: FirstFillView | null;
  empty: number;
}) {
  const start = useStartFirstFill(projectId);
  const running = firstFill?.status === "running";
  const failed = firstFill?.status === "failed";
  if (!running && !failed && empty === 0) return null;
  return (
    <div
      role="status"
      aria-label={DOC_COPY.fillLabel}
      className="space-y-2 rounded-md bg-muted px-3 py-2 text-sm"
    >
      {running ? (
        <p>{DOC_COPY.fillRunning}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p>
            {failed
              ? DOC_COPY.fillFailed(firstFill.message ?? "no reason was recorded.")
              : DOC_COPY.fillEmpty(empty)}
          </p>
          {empty > 0 && (
            <ActionButton
              mutation={start}
              pending="Starting…"
              done={false}
              size="sm"
              className="ml-auto h-11 sm:h-8"
            >
              {failed ? DOC_COPY.fillAgain : DOC_COPY.fillStart}
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The page's pending changes (AI-740): how many, and Send while no docs PR is open; else the open
 * PR's link and who merges it (Andy, when it changes a kept path or Autopilot sent it, AI-1415).
 */
function ChangesBar({
  projectId,
  pending,
  pullRequest,
  briefTrimmed,
}: {
  projectId: string;
  pending: number;
  pullRequest: DocsPullRequest | null;
  briefTrimmed: readonly string[];
}) {
  const { send } = useSectionChanges(projectId);
  if (pending === 0 && !pullRequest) return null;
  const href = pullRequest ? safeUrl(pullRequest.url) : null;
  return (
    <div
      role="status"
      aria-label={DOC_COPY.changesLabel}
      className="space-y-2 rounded-md bg-attention/20 px-3 py-2 text-sm text-attention"
    >
      {pullRequest ? (
        <p>
          {DOC_COPY.inPullRequest(pending)}{" "}
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2"
            >
              PR #{pullRequest.number}
            </a>
          ) : (
            `PR #${pullRequest.number}`
          )}
          .{" "}
          {pullRequest.keptFiles.length > 0
            ? DOC_COPY.keptMerge(pullRequest.keptFiles)
            : isAutopilotDocsBranch(pullRequest.branch)
              ? DOC_COPY.autopilotMerge
              : DOC_COPY.modeMerge}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p>{DOC_COPY.notSent(pending)}</p>
          {/* AI-774: Send stays the bar's one filled button. */}
          <Button asChild type="button" size="sm" variant="outline" className="ml-auto h-11 sm:h-8">
            <Link to="/p/$projectId/plan" params={{ projectId }}>
              Plan this change
            </Link>
          </Button>
          <ActionButton
            mutation={send}
            pending="Sending…"
            done={false}
            size="sm"
            className="h-11 sm:h-8"
          >
            {DOC_COPY.send}
          </ActionButton>
        </div>
      )}
      {briefTrimmed.length > 0 && <p>{DOC_COPY.briefTrimmed(briefTrimmed)}</p>}
    </div>
  );
}

/**
 * The one-line unread strip (AI-784): how many product and tech changes merged since Andy last
 * opened What changed, and the link to it. Hidden when there are none.
 */
function UnreadStrip({
  projectId,
  changes,
}: {
  projectId: string;
  changes: { product: number; tech: number } | null;
}) {
  if (!changes || changes.product + changes.tech === 0) return null;
  return (
    <p
      role="status"
      aria-label={DOC_COPY.unreadLabel}
      className="flex flex-wrap items-center gap-2 rounded-md bg-muted px-3 py-2 text-sm"
    >
      {unreadLine(changes.product, changes.tech)}
      <Link
        to="/p/$projectId/insights"
        params={{ projectId }}
        hash={WHAT_CHANGED_ANCHOR}
        className="ml-auto underline underline-offset-2"
      >
        {DOC_COPY.seeWhatChanged}
      </Link>
    </p>
  );
}

/** One section with Edit, and its pending change marked with Discard (AI-740). */
function EditableSection({
  projectId,
  section: s,
  meta,
  fileHref,
  changedAt,
  onOpen,
}: {
  projectId: string;
  section: SectionView;
  meta: React.ReactNode;
  fileHref: (path: string) => string;
  /** AI-784: the newest merge that changed it since Andy last opened it; null when none. */
  changedAt: string | null;
  /** Andy opened the section: its mark clears. */
  onOpen: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const { discard } = useSectionChanges(projectId);
  // A folder is a list of files, and a cut text can't be saved whole: both are edited in the repo.
  const editable = s.kind !== "folder" && (!s.truncated || s.pending !== null);
  return (
    <DocSection
      id={sectionAnchor(s)}
      title={s.title}
      meta={meta}
      actions={
        <>
          {changedAt && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-11 sm:h-8"
              title={DOC_COPY.changedHint}
              onClick={onOpen}
            >
              {DOC_COPY.changedMark(dateOnly(changedAt))}
            </Button>
          )}
          {s.pending && <Badge variant="attention">{DOC_COPY.pendingMark}</Badge>}
          {s.pending && s.pendingStale && (
            <span title={DOC_COPY.staleHint}>
              <Badge variant="attention">{DOC_COPY.staleMark}</Badge>
            </span>
          )}
          {s.pending && !editing && (
            // Its error shows below the section's header, where the header has room.
            <ActionButton
              mutation={discard}
              variables={s.id}
              pending="Discarding…"
              done={false}
              showError={false}
              variant="outline"
              size="sm"
              className="h-11 sm:h-8"
            >
              {DOC_COPY.discard}
            </ActionButton>
          )}
          {editable && !editing && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-11 sm:h-8"
              onClick={() => setEditing(true)}
            >
              {DOC_COPY.edit}
            </Button>
          )}
        </>
      }
    >
      {discard.error && <QueryError error={discard.error} />}
      {editing ? (
        <SectionEditor projectId={projectId} section={s} onClose={() => setEditing(false)} />
      ) : (
        <SectionBody projectId={projectId} section={s} fileHref={fileHref} />
      )}
    </DocSection>
  );
}

/** The section's markdown in an editor; Save stores it as a pending change. */
function SectionEditor({
  projectId,
  section: s,
  onClose,
}: {
  projectId: string;
  section: SectionView;
  onClose: () => void;
}) {
  const { save } = useSectionChanges(projectId);
  const [text, setText] = useState(s.pending?.markdown ?? s.markdown ?? "");
  const over = text.length > SECTION_EDIT_MAX_CHARS;
  return (
    <form className="space-y-2" onSubmit={(e) => e.preventDefault()}>
      <MarkdownTextarea
        autoGrow
        aria-label={`${s.title} markdown`}
        value={text}
        rows={6}
        className="text-base sm:text-sm"
        onChange={(e) => setText(e.target.value)}
      />
      <p className={over ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
        {DOC_COPY.chars(text.length, SECTION_EDIT_MAX_CHARS)}
      </p>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className="h-11 sm:h-9" onClick={onClose}>
          Cancel
        </Button>
        <ActionButton
          type="submit"
          className="h-11 sm:h-9"
          mutation={save}
          variables={{ sectionId: s.id, markdown: text }}
          disabled={over}
          pending="Saving…"
          done={false}
          onDone={onClose}
        >
          {DOC_COPY.save}
        </ActionButton>
      </div>
    </form>
  );
}

/** `product.users` → `users`: the section's own URL on its page. */
const sectionAnchor = (s: SectionView) => s.id.split(".")[1] ?? s.id;

const outlineItem = (s: SectionView) => ({
  id: sectionAnchor(s),
  label: s.title,
  ...(s.state === "missing" ? { mark: DOC_COPY.emptyMark } : {}),
});

function SectionBody({
  projectId,
  section: s,
  fileHref,
}: {
  projectId: string;
  section: SectionView;
  fileHref: (path: string) => string;
}) {
  const foldId = `${projectId}.${s.id}`;
  const cut = s.truncated && (
    <p className="text-xs text-muted-foreground">
      {s.entries ? DOC_COPY.cutFolder(s.entries.length) : DOC_COPY.cut}
    </p>
  );
  if (s.pending) return <PendingChange section={s} pending={s.pending} foldId={foldId} />;
  const docs = folderDocs(s, foldId, fileHref);
  if (docs) return docs;
  if (s.state === "missing" || (s.markdown === null && !s.entries?.length))
    return (
      <p className="rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
        {EMPTY_PROMPT[s.id]}
      </p>
    );
  if (s.entries) {
    // A folder: one row per file. Decisions read newest first (their numbers rise), unless the
    // read was cut: it keeps the first names, so the newest are the ones missing.
    const newestFirst = s.id === "architecture.decisions" && !s.truncated;
    const rows = newestFirst ? [...s.entries].reverse() : s.entries;
    return (
      <>
        <FileRows id={foldId} title={s.title} rows={rows} fileHref={fileHref} />
        {cut}
      </>
    );
  }
  return (
    <>
      <FoldableText id={foldId}>
        <Markdown>{s.markdown ?? ""}</Markdown>
      </FoldableText>
      {cut}
    </>
  );
}

/**
 * AI-1010: a Features or Glossary folder read as docs: its rows or terms, a note when the read
 * was cut, and the files it left out. Null for any other section, or one with nothing read.
 */
function folderDocs(s: SectionView, foldId: string, fileHref: (path: string) => string) {
  const skippedCount = s.skipped?.length ?? 0;
  const skipped = skippedCount > 0 && (
    <p className="text-xs text-muted-foreground">{DOC_COPY.skipped(s.skipped ?? [])}</p>
  );
  if (s.features && s.features.length + skippedCount > 0)
    return (
      <>
        <FeatureList id={foldId} features={s.features} fileHref={fileHref} />
        {s.truncated && (
          <p className="text-xs text-muted-foreground">{DOC_COPY.cutDocs(s.features.length)}</p>
        )}
        {skipped}
      </>
    );
  if (s.glossary && s.glossary.length + skippedCount > 0)
    return (
      <>
        <GlossaryList id={foldId} groups={s.glossary} />
        {s.truncated && <p className="text-xs text-muted-foreground">{DOC_COPY.cutGlossary}</p>}
        {skipped}
      </>
    );
  return null;
}

/** `0272-product-and-architecture-sections.md` → "0272 product and architecture sections". */
const entryName = (name: string) => name.replace(/\.md$/i, "").replace(/[-_]+/g, " ");

/** A folder's files, one row each; past `FOLD_ROWS` only the first rows render until opened. */
function FileRows({
  id,
  title,
  rows,
  fileHref,
}: {
  id: string;
  title: string;
  rows: readonly SectionEntry[];
  fileHref: (path: string) => string;
}) {
  const [open, toggle] = useFold(id);
  const shown = open ? rows : rows.slice(0, FOLD_ROWS);
  return (
    <div>
      <ul className="divide-y divide-border rounded-md border border-border" aria-label={title}>
        {shown.map((e) => (
          <li key={e.path}>
            <a
              href={safeUrl(fileHref(e.path))}
              target="_blank"
              rel="noreferrer"
              className="flex min-h-11 items-center px-3 text-sm hover:bg-foreground/5 sm:min-h-8"
            >
              {entryName(e.name)}
            </a>
          </li>
        ))}
      </ul>
      {rows.length > FOLD_ROWS && (
        <FoldButton open={open} onToggle={toggle} label={`Show all (${rows.length} rows)`} />
      )}
    </div>
  );
}

/** "docs/product/brief.md#users on main · confirmed Dec 8 by PR #731" */
function SectionMeta({
  section: s,
  href,
  branch,
}: {
  section: SectionView;
  href: string;
  branch: string;
}) {
  const safe = safeUrl(href);
  const path = <span className="font-mono">{s.path}</span>;
  return (
    <>
      {safe ? (
        <a
          href={safe}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          {path}
        </a>
      ) : (
        path
      )}
      {s.state === "missing" ? ` · not on ${branch} yet` : ` on ${branch}`}
      {s.lastConfirmed ? (
        <Confirmed confirmation={s.lastConfirmed} />
      ) : (
        ` · ${DOC_COPY.notConfirmed}`
      )}
    </>
  );
}

function Confirmed({ confirmation: { at, by } }: { confirmation: SectionConfirmation }) {
  const when = ` · confirmed ${dateOnly(at)} by `;
  if (by.kind === "owner") return <>{when}you</>;
  if (by.kind === "review") return <>{when}the weekly review</>;
  const href = safeUrl(by.url);
  return (
    <>
      {when}
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          PR #{by.number}
        </a>
      ) : (
        `PR #${by.number}`
      )}
    </>
  );
}
