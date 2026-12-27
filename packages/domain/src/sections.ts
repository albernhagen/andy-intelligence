import {
  DocsFilePath,
  SectionId,
  SectionMapFile,
  SectionPage,
  WorkTrackerError,
  type CodeHost,
  type EventActor,
  type FirstFillView,
  type PendingSectionChange,
  type Project,
  type SectionView,
  type SectionsView,
  type WorkTracker,
} from "@andy/contracts";
import { ADR_DIR } from "./adr-numbers";
import { briefTrimmed as briefTrimmedOf } from "./brief-trim";
import { can } from "./permissions";
import { OVERVIEW_PATH } from "./architecture-seed";
import { readFeatureDocs, readGlossary } from "./section-docs";

/**
 * Product and architecture sections (AI-738, ADR-0272): the fixed sections of each project's
 * Product and Architecture pages, the repo path that backs each, and their read. The repo's files
 * are the source of truth; `docs/sections.json` may point any section at another file, a heading
 * in a file or a folder. Section text is untrusted data: shown and passed on, never obeyed.
 */

/** The repo file that maps sections to other paths; unmapped sections use the default layout. */
export const SECTION_MAP_PATH = "docs/sections.json";
/** Characters of one section's text a read returns at most; longer text is cut and marked. */
export const SECTION_MAX_CHARS = 20_000;
/** Entries of a folder section a read returns at most. */
const SECTION_MAX_ENTRIES = 500;

interface SectionSpec {
  page: SectionPage;
  title: string;
  /** Where the section lives in a project with no map: outside every owner-merge path. */
  defaultPath: string;
}

/** Every section in page order. The default layout: one file per section, one folder for ADRs. */
export const SECTIONS: Readonly<Record<SectionId, SectionSpec>> = {
  "product.overview": {
    page: "product",
    title: "Overview and vision",
    defaultPath: "docs/product/overview.md",
  },
  "product.users": { page: "product", title: "Users", defaultPath: "docs/product/users.md" },
  "product.goals": {
    page: "product",
    title: "Goals and non-goals",
    defaultPath: "docs/product/goals.md",
  },
  "product.features": {
    page: "product",
    title: "Features",
    defaultPath: "docs/product/features.md",
  },
  "product.glossary": {
    page: "product",
    title: "Glossary",
    defaultPath: "docs/product/glossary.md",
  },
  "product.questions": {
    page: "product",
    title: "Open questions",
    defaultPath: "docs/product/open-questions.md",
  },
  // AI-937: ideas for after version one; the brief keeps a short copy, marked out of scope.
  "product.future": {
    page: "product",
    title: "Future ideas",
    defaultPath: "docs/product/future-ideas.md",
  },
  "architecture.overview": {
    page: "architecture",
    title: "Overview",
    defaultPath: OVERVIEW_PATH,
  },
  "architecture.components": {
    page: "architecture",
    title: "Components",
    defaultPath: "docs/architecture/components.md",
  },
  "architecture.data": {
    page: "architecture",
    title: "Data",
    defaultPath: "docs/architecture/data.md",
  },
  "architecture.services": {
    page: "architecture",
    title: "Outside services",
    defaultPath: "docs/architecture/outside-services.md",
  },
  "architecture.decisions": {
    page: "architecture",
    title: "Decisions",
    defaultPath: `${ADR_DIR}/`,
  },
  "architecture.constraints": {
    page: "architecture",
    title: "Constraints and quality bar",
    defaultPath: "docs/architecture/constraints.md",
  },
  "architecture.questions": {
    page: "architecture",
    title: "Open questions",
    defaultPath: "docs/architecture/open-questions.md",
  },
};

/** The sections of one page, in order. */
export function sectionsOf(page: SectionPage): SectionId[] {
  return SectionId.options.filter((id) => SECTIONS[id].page === page);
}

/** AI-778: a section not confirmed for this many days is listed on the State page. */
export const SECTION_STALE_DAYS = 30;

/**
 * Sections that are written but not confirmed in the last SECTION_STALE_DAYS (never confirmed
 * counts), oldest first: the State page's "not confirmed" list. Missing and folder sections are
 * left out: they have no text to confirm.
 */
export function staleSections(
  views: readonly Pick<SectionView, "id" | "state" | "kind" | "lastConfirmed">[],
  now: Date,
): { id: SectionId; confirmedAt: string | null }[] {
  const cutoff = now.getTime() - SECTION_STALE_DAYS * 86_400_000;
  return views
    .filter((v) => v.state === "present" && v.kind !== "folder")
    .map((v) => ({ id: v.id, confirmedAt: v.lastConfirmed?.at ?? null }))
    .filter((v) => v.confirmedAt === null || Date.parse(v.confirmedAt) < cutoff)
    .sort((a, b) => (a.confirmedAt ?? "").localeCompare(b.confirmedAt ?? ""));
}

/** How a project's sections map to paths: the default layout overlaid with `docs/sections.json`. */
export interface SectionLayout {
  paths: Record<SectionId, string>;
  layout: "default" | "repo";
  mapProblem: string | null;
}

const MAP_PROBLEM_MAX = 300;

/**
 * Resolves the layout from the map file's text (null when absent). An invalid file is reported
 * and ignored whole, so a typo never points one section at the wrong place.
 */
export function resolveLayout(mapText: string | null): SectionLayout {
  const paths = Object.fromEntries(
    SectionId.options.map((id) => [id, SECTIONS[id].defaultPath]),
  ) as Record<SectionId, string>;
  if (mapText === null) return { paths, layout: "default", mapProblem: null };
  let json: unknown;
  try {
    json = JSON.parse(mapText);
  } catch {
    return { paths, layout: "default", mapProblem: `${SECTION_MAP_PATH} isn't valid JSON` };
  }
  const parsed = SectionMapFile.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "the file";
    const problem = `${SECTION_MAP_PATH}: ${where}: ${issue?.message ?? "invalid"}`;
    return { paths, layout: "default", mapProblem: problem.slice(0, MAP_PROBLEM_MAX) };
  }
  const mapped = Object.entries(parsed.data.sections) as [SectionId, string][];
  for (const [id, path] of mapped) paths[id] = path;
  return { paths, layout: mapped.length > 0 ? "repo" : "default", mapProblem: null };
}

/** A heading's anchor as GitHub makes it: lower case, punctuation dropped, spaces to hyphens. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/**
 * Where the heading whose anchor is `slug` sits, as line indexes: its heading line, and its body
 * from the next line up to (not including) the next heading of the same or a higher level; null
 * when no heading has that anchor. Repeated headings get GitHub's `-1`, `-2` suffixes. Fenced code
 * is skipped.
 */
export function headingRange(
  markdown: string,
  slug: string,
): { heading: number; start: number; end: number } | null {
  const lines = markdown.split("\n");
  let inFence = false;
  let start = -1;
  let level = 0;
  const seen = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (FENCE.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = HEADING.exec(line);
    if (!m) continue;
    const depth = m[1]?.length ?? 0;
    if (start >= 0 && depth <= level) return { heading: start - 1, start, end: i };
    if (start >= 0) continue;
    const base = headingSlug(m[2] ?? "");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    if ((n === 0 ? base : `${base}-${n}`) === slug) {
      start = i + 1;
      level = depth;
    }
  }
  return start >= 0 ? { heading: start - 1, start, end: lines.length } : null;
}

/**
 * The text under the heading whose anchor is `slug`, without the heading line; null when no
 * heading has that anchor (`headingRange`).
 */
export function sliceHeading(markdown: string, slug: string): string | null {
  const range = headingRange(markdown, slug);
  if (!range) return null;
  return markdown.split("\n").slice(range.start, range.end).join("\n").trim();
}

interface PathParts {
  kind: SectionView["kind"];
  file: string;
  anchor: string | null;
}

export function pathParts(path: string): PathParts {
  if (path.endsWith("/")) return { kind: "folder", file: path.slice(0, -1), anchor: null };
  const hash = path.indexOf("#");
  if (hash < 0) return { kind: "file", file: path, anchor: null };
  return { kind: "heading", file: path.slice(0, hash), anchor: path.slice(hash + 1) };
}

function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= SECTION_MAX_CHARS) return { text, truncated: false };
  return { text: text.slice(0, SECTION_MAX_CHARS), truncated: true };
}

/**
 * A file or heading section's text as a page read shows it, from its file's text: the whole file
 * or the text under its heading, cut at the read cap; null when the file or heading is missing.
 * A pending change's `base` (AI-1289) is taken the same way, so the two compare.
 */
export function sectionText(fileText: string | null, path: string): string | null {
  const { anchor } = pathParts(path);
  const body = fileText === null || anchor === null ? fileText : sliceHeading(fileText, anchor);
  return body === null ? null : capText(body).text;
}

const sameText = (a: string | null | undefined, b: string | null) =>
  (a ?? "").trim() === (b ?? "").trim();

/**
 * AI-1289: the section changed on the default branch since the pending change was saved (its
 * base differs from `current`). A change stored before bases were kept is never stale.
 */
export function isStaleChange(
  change: Pick<PendingSectionChange, "base">,
  current: string | null,
): boolean {
  return change.base !== undefined && !sameText(change.base, current);
}

/**
 * AI-1289: a review fix that no longer applies: the section changed since it was written, or its
 * text is already the section's text on the default branch.
 */
export function isSpentReviewFix(
  change: Pick<PendingSectionChange, "base" | "markdown" | "source">,
  current: string | null,
): boolean {
  if (change.source !== "review") return false;
  return isStaleChange(change, current) || (current !== null && sameText(change.markdown, current));
}

/**
 * How long a page read is reused per project and instance (ADR-0028): a read costs up to one
 * code-host call per distinct backing file plus the map file. Edits show within a minute.
 */
export const SECTIONS_CACHE_MS = 60_000;
/** Pages cached per instance; past it the cache starts over. */
const SECTIONS_CACHE_MAX = 200;
/**
 * AI-1010: how long a Features or Glossary folder's parsed docs are reused. Each read costs one
 * code-host call per doc (up to 200), so it is kept longer than the page: a doc edit shows within
 * ten minutes. A read that failed (threw or came back empty) isn't kept; a file that won't parse is.
 */
export const SECTION_DOCS_CACHE_MS = 10 * 60_000;

/** The parsed docs a folder section shows (AI-1010). */
type FolderDocs = Pick<SectionView, "features" | "glossary" | "skipped" | "truncated">;

/**
 * Reads a project's Product or Architecture page (AI-738): each section's text or folder listing
 * from the default branch, where it lives, and when it was last confirmed. Who may read the
 * project is checked once at the API and MCP edge (`ProjectAccess`, AI-252) before this runs.
 */
export class SectionService {
  private readonly cache = new Map<string, { at: number; view: SectionsView }>();
  private readonly docsCache = new Map<string, { at: number; docs: FolderDocs }>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date,
    /**
     * AI-740: notices a merged or closed docs PR before each read. AI-1289: drops review fixes
     * the read found spent; returns the sections whose fix it dropped.
     */
    private readonly edits: {
      refresh(projectId: string): Promise<void>;
      dropReviewFixes?(
        projectId: string,
        fixes: readonly Pick<PendingSectionChange, "sectionId" | "at">[],
      ): Promise<SectionId[]>;
    } | null = null,
    /** AI-741: the project's last first-fill task, shown on both pages; absent: none shown. */
    private readonly firstFill: {
      view(project: Project): Promise<FirstFillView | null>;
    } | null = null,
  ) {}

  /**
   * The sections a first fill may draft (AI-741): on either page, backed by a markdown file or a
   * heading in one under `docs/`, with no text on the default branch (missing, or only blank
   * lines). Folder sections are never drafted. Read fresh, never from the cache, so a section
   * written a moment ago counts as written. Null when the repo can't be read.
   */
  async emptySections(project: Project): Promise<FirstFillSection[] | null> {
    const out: FirstFillSection[] = [];
    for (const page of SectionPage.options) {
      const view = await this.readPage(project, page);
      if (!view.readable) return null;
      for (const sec of view.sections) {
        if (isEmptySection(sec)) out.push({ id: sec.id, title: sec.title, path: sec.path });
      }
    }
    return out;
  }

  /**
   * Unsent text (`pending`) shows only to a caller who may edit sections: until it passes a docs
   * PR and merges, agents and other readers see the default branch alone (AI-740, ADR-0286).
   */
  async read(projectId: string, page: SectionPage, actor: EventActor): Promise<SectionsView> {
    await this.edits?.refresh(projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const key = `${projectId}:${page}`;
    const nowMs = this.now().getTime();
    const hit = this.cachedPage(key, nowMs);
    let view = hit.view;
    // When the repo was read: a change saved after it may hold a newer base than this read.
    const readAt = hit.at;
    if (!view) {
      view = await this.readPage(project, page);
      // Only a good read is reused: a failure is tried again on the next call.
      if (view.readable) {
        if (this.cache.size >= SECTIONS_CACHE_MAX) this.cache.clear();
        this.cache.set(key, { at: nowMs, view });
      }
    }
    if (!view.readable) return view;
    // Last confirmed, pending changes and the docs PR come from the project on every read, so a
    // save, a discard or a merge shows at once (AI-740).
    const editor = can(actor, "edit_sections", projectId);
    const dropped = new Set(await this.dropSpent(project, view.sections, readAt));
    const kept = project.pendingSectionChanges.filter((c) => !dropped.has(c.sectionId));
    const sections = withPending(view.sections, project, editor ? kept : []);
    const firstFill = (await this.firstFill?.view(project)) ?? null;
    // The same rule the first fill applies (`emptySections`, less pending changes), so the page
    // never offers a draft the server would refuse.
    const allPending = new Set(kept.map((c) => c.sectionId));
    const draftable = editor
      ? view.sections.filter((s) => isEmptySection(s) && !allPending.has(s.id)).length
      : 0;
    const briefTrimmed = editor ? briefTrimmedOf(kept) : [];
    return {
      ...view,
      sections,
      pullRequest: project.docsPullRequest,
      firstFill,
      draftable,
      briefTrimmed,
    };
  }

  /** The page's read still within `SECTIONS_CACHE_MS` and when it was read; else none, read now. */
  private cachedPage(key: string, nowMs: number): { at: number; view: SectionsView | null } {
    const cached = this.cache.get(key);
    return cached && nowMs - cached.at < SECTIONS_CACHE_MS ? cached : { at: nowMs, view: null };
  }

  /**
   * AI-1289: drops the page's review fixes that no longer apply (`isSpentReviewFix`), unless a
   * docs PR is open (it may hold them). Only fixes saved before the repo was read: a newer one's
   * base may be newer than this read's text. Returns the dropped sections.
   */
  private async dropSpent(
    project: Project,
    sections: readonly SectionView[],
    readAt: number,
  ): Promise<SectionId[]> {
    if (!this.edits?.dropReviewFixes || project.docsPullRequest) return [];
    const current = new Map(sections.map((s) => [s.id, s]));
    const spent = project.pendingSectionChanges.filter((c) => {
      const sec = current.get(c.sectionId);
      return (
        sec !== undefined &&
        sec.kind !== "folder" &&
        Date.parse(c.at) < readAt &&
        isSpentReviewFix(c, currentText(sec))
      );
    });
    if (spent.length === 0) return [];
    return this.edits.dropReviewFixes(project.id, spent);
  }

  private async readPage(project: Project, page: SectionPage): Promise<SectionsView> {
    if (!this.codeHost) return { readable: false, problem: "GitHub is not connected" };
    const host = this.codeHost;
    const repoName = project.repos[0];
    if (!repoName) return { readable: false, problem: `project ${project.key} has no repo` };
    try {
      const repo = await host.getRepo(repoName);
      if (!repo) return { readable: false, problem: `the App isn't installed on ${repoName}` };
      const ref = repo.defaultBranch;
      const layout = resolveLayout(await host.readFile(repo.fullName, SECTION_MAP_PATH, ref));
      const ids = sectionsOf(page);
      const parts = new Map(ids.map((id) => [id, pathParts(layout.paths[id])]));
      // One read per distinct file or folder, however many sections share it.
      const files = new Set<string>();
      const folders = new Set<string>();
      for (const p of parts.values()) (p.kind === "folder" ? folders : files).add(p.file);
      const [fileTexts, folderNames] = await Promise.all([
        readAll([...files], (f) => host.readFile(repo.fullName, f, ref)),
        readAll([...folders], (f) => host.listFiles(repo.fullName, f, ref)),
      ]);
      const docs = new Map<SectionId, FolderDocs>();
      for (const id of ids) {
        const p = parts.get(id);
        const names = p?.kind === "folder" ? (folderNames.get(p.file) ?? null) : null;
        if (!p || names === null) continue;
        const read = await this.folderDocs(host, { repo: repo.fullName, ref }, id, p.file, names);
        if (read) docs.set(id, read);
      }
      const sections = ids.map((id): SectionView => {
        const p = parts.get(id) ?? pathParts(layout.paths[id]);
        const base = {
          id,
          title: SECTIONS[id].title,
          path: layout.paths[id],
          kind: p.kind,
          lastConfirmed: null,
          pending: null,
          pendingStale: false,
        };
        if (p.kind === "folder") {
          const names = folderNames.get(p.file) ?? null;
          if (names === null) {
            return { ...base, state: "missing", markdown: null, entries: null, truncated: false };
          }
          const entries = names
            .slice(0, SECTION_MAX_ENTRIES)
            .map((name) => ({ name, path: `${p.file}/${name}` }));
          const truncated = names.length > SECTION_MAX_ENTRIES;
          const read = docs.get(id);
          return { ...base, state: "present", markdown: null, entries, truncated, ...read };
        }
        const text = fileTexts.get(p.file) ?? null;
        const body = text === null || p.anchor === null ? text : sliceHeading(text, p.anchor);
        if (body === null) {
          return { ...base, state: "missing", markdown: null, entries: null, truncated: false };
        }
        return {
          ...base,
          state: "present",
          markdown: sectionText(text, layout.paths[id]),
          entries: null,
          truncated: body.length > SECTION_MAX_CHARS,
        };
      });
      return {
        readable: true,
        page,
        repo: repo.fullName,
        defaultBranch: ref,
        layout: layout.layout,
        mapProblem: layout.mapProblem,
        sections,
        pullRequest: null,
        firstFill: null,
        draftable: 0,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "sections read failed",
          component: "sections",
          projectId: project.id,
          page,
          error: message,
        }),
      );
      return { readable: false, problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }

  /**
   * AI-1010: a Features folder's feature docs, or the glossary folder's groups and terms; null for
   * any other folder section. A glossary folder whose file list can't be read is named skipped.
   */
  private async folderDocs(
    host: CodeHost,
    { repo, ref }: { repo: string; ref: string },
    id: SectionId,
    folder: string,
    names: readonly string[],
  ): Promise<FolderDocs | null> {
    if (id !== "product.features" && id !== "product.glossary") return null;
    const key = `${repo}:${ref}:${id}:${folder}`;
    const nowMs = this.now().getTime();
    const cached = this.docsCache.get(key);
    if (cached && nowMs - cached.at < SECTION_DOCS_CACHE_MS) return cached.docs;
    const read = (path: string) => host.readFile(repo, path, ref);
    let docs: FolderDocs;
    let failed: string[];
    if (id === "product.features") {
      const r = await readFeatureDocs(folder, names, read);
      docs = { features: r.features, skipped: r.skipped, truncated: r.truncated };
      failed = r.failed;
    } else {
      const tree = await host.listTree(repo, ref).catch(() => null);
      if (!tree) return { glossary: [], skipped: [`${folder}/`], truncated: false };
      const r = await readGlossary(folder, tree.paths, read);
      docs = { glossary: r.glossary, skipped: r.skipped, truncated: r.truncated || tree.truncated };
      failed = r.failed;
    }
    // A file that won't parse stays broken until it changes, so it is cached; a failed read isn't.
    if (failed.length === 0) {
      if (this.docsCache.size >= SECTIONS_CACHE_MAX) this.docsCache.clear();
      this.docsCache.set(key, { at: nowMs, docs });
    }
    return docs;
  }
}

/** A section a first fill may draft (AI-741): where it lives and what it is called. */
export interface FirstFillSection {
  id: SectionId;
  title: string;
  path: string;
}

/** Sections only Andy writes (AI-937): his future ideas are never drafted from the repo. */
const OWNER_ONLY: ReadonlySet<SectionId> = new Set(["product.future"]);

/**
 * Each section with its last confirmation and, from `changes` (empty for a caller who may not
 * edit sections), its pending change and whether that change is out of date (AI-1289).
 */
function withPending(
  sections: readonly SectionView[],
  project: Pick<Project, "sectionConfirmations">,
  changes: readonly PendingSectionChange[],
): SectionView[] {
  const pending = new Map(changes.map((c) => [c.sectionId, c]));
  return sections.map((sec) => {
    const change = pending.get(sec.id) ?? null;
    return {
      ...sec,
      lastConfirmed: project.sectionConfirmations[sec.id] ?? null,
      pending: change,
      pendingStale: change !== null && isStaleChange(change, currentText(sec)),
    };
  });
}

/** A file or heading section's text on the default branch; null when missing. */
const currentText = (sec: Pick<SectionView, "state" | "markdown">) =>
  sec.state === "missing" ? null : sec.markdown;

/**
 * True for a file or heading section under `docs/` with no text: missing, or blank. A section
 * with any text, a folder, one mapped outside a markdown file or one only Andy writes is never
 * empty here.
 */
export function isEmptySection(
  sec: Pick<SectionView, "id" | "kind" | "state" | "markdown" | "path">,
) {
  if (sec.kind === "folder" || OWNER_ONLY.has(sec.id)) return false;
  if (!DocsFilePath.safeParse(pathParts(sec.path).file).success) return false;
  return sec.state === "missing" || (sec.markdown ?? "").trim() === "";
}

async function readAll<T>(
  keys: string[],
  read: (key: string) => Promise<T | null>,
): Promise<Map<string, T | null>> {
  const values = await Promise.all(keys.map(read));
  return new Map(keys.map((k, i) => [k, values[i] ?? null]));
}
