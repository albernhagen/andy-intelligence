import { Link, useParams } from "@tanstack/react-router";
import type { SectionConfirmation, SectionEntry, SectionView } from "@andy/contracts";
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
import { QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { fileUrl, sectionUrl, useSections } from "@/lib/doc-page-queries";
import { dateOnly } from "@/lib/format";
import { showsError } from "@/lib/live";
import { DOC_COPY, DOC_PAGES, EMPTY_PROMPT, type DocPageKey } from "@/lib/product-pages";

/**
 * The Product and Architecture pages (AI-739, epic AI-737; AI-765 design) under
 * `/p/<project>/product` and `/p/<project>/architecture`: each section read from the project's
 * repo on its default branch (AI-738, ADR-0272: the repo is the truth), on the reading layout.
 * The sections agents read come first and the outline names them. Each section links its file
 * and says when it was last confirmed; an empty one says what will fill it; a folder lists its
 * files. Read only: AI-740 edits in place; until then the brief's sections link the Brief page's
 * editor, linked once from the first. Section text is repo content: rendered through the shared safe markdown renderer.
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
  return (
    <ReadingLayout outline={outline}>
      {mapProblem && (
        <p className="rounded-md bg-attention/15 px-3 py-2 text-sm text-attention">
          {DOC_COPY.mapIgnored(mapProblem)}
        </p>
      )}
      {sections.map((s) => (
        <DocSection
          key={s.id}
          id={sectionAnchor(s)}
          title={s.title}
          meta={
            <SectionMeta
              section={s}
              href={sectionUrl(repo, defaultBranch, s.path)}
              branch={defaultBranch}
            />
          }
          actions={
            page === "product" && s.id === "product.overview" ? (
              <EditBriefLink projectId={projectId} />
            ) : null
          }
        >
          <SectionBody projectId={projectId} section={s} fileHref={fileHref} />
        </DocSection>
      ))}
    </ReadingLayout>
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

/** Until AI-740 edits sections in place, the brief's sections are edited on the Brief page. */
function EditBriefLink({ projectId }: { projectId: string }) {
  return (
    <Button asChild variant="outline" size="sm" className="h-11 sm:h-8">
      <Link to="/p/$projectId/product/brief" params={{ projectId }}>
        {DOC_COPY.editBrief}
      </Link>
    </Button>
  );
}
