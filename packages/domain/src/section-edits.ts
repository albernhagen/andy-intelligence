import {
  DocsFilePath,
  SECTION_EDIT_MAX_CHARS,
  WorkTrackerError,
  type CodeHost,
  type DocsPullRequest,
  type EventActor,
  type PendingSectionChange,
  type ProposedPullRequest,
  type Project,
  type Repo,
  type SectionChangeSource,
  type SectionChanges,
  type SectionId,
  type SectionPage,
  type SectionSendResult,
  type WorkTracker,
} from "@andy/contracts";
import { appPrBody } from "./app-pr-note";
import { BRIEF_PATH } from "./brief-render";
import { buildBrief } from "./brief-build";
import { feedsBrief } from "./brief-trim";
import { DomainError } from "./errors";
import { keptFiles } from "./merge-verdict";
import { requireCan } from "./permissions";
import { baseOf, withBase } from "./section-base";
import { dropOnRead, fixReason, isApplied } from "./section-fixes";
import { SECTIONS, SECTION_MAP_PATH, headingRange, pathParts, resolveLayout } from "./sections";

/** A new brief's first line, as `renderBrief` starts one, before the sections fill it. */
const NEW_BRIEF = "# Project brief\n";

/**
 * Section edits in place (AI-740, ADR-0286): a saved edit is stored on the project as a pending
 * change and shown in place; `send` opens one docs PR holding all of them, with the App's
 * identity; a later edit or discard is committed on that open PR. When the PR merges, its pending
 * changes clear and their sections are confirmed by Andy; closed unmerged, the changes stay
 * pending for the next send. The repo stays the source of truth: nothing reaches the default
 * branch but through the PR, merged by the project's merge mode (kept paths wait for Andy).
 * Section text is untrusted: agents read it through the repo as data.
 */

/** Every docs PR's branch starts with this; at most one is open per project. */
export function docsBranchPrefix(projectId: string): string {
  return `docs/${projectId}-`;
}
/** Characters all of a project's pending changes may hold together: one docs PR's cap. */
export const DOCS_PR_MAX_CHARS = 100_000;
/** Docs PRs opened per instance per rolling hour (ADR-0028); more are refused until it frees. */
export const DOCS_PRS_PER_HOUR = 5;
const HOUR_MS = 60 * 60_000;
/** How often a page read asks the code host whether the docs PR merged (ADR-0028). */
export const DOCS_PR_CHECK_MS = 60_000;
/** Projects whose last check is remembered per instance; past it the memory starts over. */
const CHECKED_MAX = 200;

/** `vision-and-goals` → "Vision and goals": a heading whose GitHub anchor is `anchor` again. */
export function headingTitle(anchor: string): string {
  const text = anchor.replace(/-/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * One file's new text: `base` (the default branch's, null when absent) with each change applied.
 * A whole-file section replaces the file; a heading section replaces the text under its heading,
 * or adds the heading at the end when the file lacks it. Whole-file changes go first.
 */
export function renderDocsFile(
  base: string | null,
  changes: readonly Pick<PendingSectionChange, "path" | "markdown">[],
): string {
  const ordered = [...changes].sort(
    (a, b) => Number(pathParts(a.path).anchor !== null) - Number(pathParts(b.path).anchor !== null),
  );
  let text = base ?? "";
  for (const change of ordered) {
    const body = change.markdown.trim();
    const { anchor } = pathParts(change.path);
    if (anchor === null) {
      text = `${body}\n`;
      continue;
    }
    const range = headingRange(text, anchor);
    if (!range) {
      const head = text.trimEnd();
      text = `${head}${head ? "\n\n" : ""}## ${headingTitle(anchor)}\n\n${body}\n`;
      continue;
    }
    const lines = text.split("\n");
    const after = lines.slice(range.end);
    const rest = after.every((l) => l.trim() === "") ? [""] : ["", ...after];
    text = [...lines.slice(0, range.start), "", body, ...rest].join("\n");
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

const fileOf = (change: Pick<PendingSectionChange, "path">) => pathParts(change.path).file;

const DOCS_PR_NOTE = {
  whatChanged: "Product and architecture sections are updated with the edits saved on their pages.",
  howItWorks:
    "Andy Intelligence kept each saved section edit as a pending change and wrote them into the files that back the sections, in this one PR.",
  risks:
    "Docs only: markdown under docs/. Agents read these sections, so a wrong line misleads planning until it is fixed.",
  howVerified:
    "Written from the saved section text; this repo's checks run on this PR. Andy read each edit before saving it.",
};

const FIRST_FILL_PR_NOTE = {
  whatChanged:
    "Product and architecture sections that had no text get a first draft, written by an agent from this repo.",
  howItWorks:
    "A read-only agent task read the repo, the brief, the architecture docs and the ADRs, and drafted each empty section; Andy read the drafts and sent them, written into the files that back them, in this one PR.",
  risks:
    "Docs only: markdown under docs/. The drafts are an agent's reading of the repo: a wrong line misleads planning until it is fixed. No section that had text is changed.",
  howVerified:
    "Only sections with no text on the default branch were written; this repo's checks run on this PR. Read each draft before merging.",
};

/** What a first fill stored (AI-741): the drafted sections and the skipped ones. */
export interface FirstFillResult {
  stored: SectionId[];
  skipped: SectionId[];
}

export class SectionEditService {
  private readonly opened: number[] = [];
  /** Projects with a write in flight on this instance: writes of one project run one at a time. */
  private readonly busy = new Set<string>();
  /** When each project's docs PR was last checked for a merge. */
  private readonly checked = new Map<string, number>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "updateProject">,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date,
    /** Test seam: the branch name's random tail. */
    private readonly suffix: () => string = () => crypto.randomUUID().slice(0, 8),
    /** The App's commit login (`<slug>[bot]`); null when unknown, so no PR is adopted. */
    private readonly appLogin: () => Promise<string | null> = () => Promise.resolve(null),
  ) {}

  /** The pending changes and the open docs PR. Owner only. */
  async list(projectId: string, actor: EventActor): Promise<SectionChanges> {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.reconcile(projectId, true);
    return { changes: project.pendingSectionChanges, pullRequest: project.docsPullRequest };
  }

  /**
   * Called before a page read: notices a merged or closed docs PR at most once a minute, skipped
   * while a change is being saved. A failed check is logged and the read goes on.
   */
  async refresh(projectId: string): Promise<void> {
    // An edit, discard or send in flight here reconciles under its lock; a read's check would
    // write from an older snapshot and could drop that change.
    if (this.busy.has(projectId)) return;
    try {
      await this.reconcile(projectId, false);
    } catch (err) {
      log("WARNING", "docs PR check failed", { projectId, error: errorText(err) });
    }
  }

  /**
   * Saves a section's new markdown as a pending change, replacing the section's earlier one. With
   * a docs PR open, the change is committed on it too. Owner only; refused over the section cap,
   * over the docs PR cap, and for a folder section.
   */
  async edit(
    projectId: string,
    sectionId: SectionId,
    markdown: string,
    actor: EventActor,
    source: SectionChangeSource = "owner",
  ): Promise<SectionChanges> {
    requireCan(actor, "edit_sections", projectId);
    if (markdown.length > SECTION_EDIT_MAX_CHARS) {
      throw new DomainError(
        "section_too_long",
        `the section is ${markdown.length} characters; the limit is ${SECTION_EDIT_MAX_CHARS}`,
        [sectionId],
      );
    }
    return this.exclusive(projectId, async () => {
      const project = await this.reconcile(projectId, true);
      const repo = await this.repoOf(project);
      const host = this.host();
      const layout = resolveLayout(
        await host.readFile(repo.fullName, SECTION_MAP_PATH, repo.defaultBranch),
      );
      const path = layout.paths[sectionId];
      const parts = pathParts(path);
      if (parts.kind === "folder" || !DocsFilePath.safeParse(parts.file).success) {
        throw new DomainError(
          "not_editable",
          `${SECTIONS[sectionId].title} is ${parts.kind === "folder" ? "a folder" : `${path}, not a markdown file`}: change its files in the repo`,
          [sectionId],
        );
      }
      const before = project.pendingSectionChanges.find((c) => c.sectionId === sectionId);
      // AI-1289: the default branch's text this edit replaces, for the diff and the stale mark.
      const current = await host.readFile(repo.fullName, parts.file, repo.defaultBranch);
      const change: PendingSectionChange = {
        sectionId,
        path,
        markdown,
        source,
        at: this.now().toISOString(),
        ...withBase(baseOf(current, path)),
      };
      const changes = [
        ...project.pendingSectionChanges.filter((c) => c.sectionId !== sectionId),
        change,
      ];
      const total = changes.reduce((n, c) => n + c.markdown.length, 0);
      if (total > DOCS_PR_MAX_CHARS) {
        throw new DomainError(
          "section_too_long",
          `pending changes would be ${total} characters; one docs PR holds at most ${DOCS_PR_MAX_CHARS}`,
          [sectionId],
        );
      }
      const touched = new Set([parts.file, ...(before ? [fileOf(before)] : [])]);
      if (feedsBrief(sectionId)) touched.add(BRIEF_PATH);
      const files = await this.render(repo, changes, touched);
      const pullRequest = project.docsPullRequest;
      if (pullRequest) {
        await this.commit(repo, pullRequest, files, `${project.key}: edit ${sectionId}`);
      }
      await this.tracker.updateProject(projectId, { pendingSectionChanges: changes });
      return { changes, pullRequest };
    });
  }

  /**
   * A weekly review's proposed fix for a drifted section (AI-778): stored as a pending change with
   * source `review`, for Andy to read, edit, discard or send. Written by the system, so no actor
   * check; the same caps as an owner's edit. Never replaces a change Andy or a chat already
   * saved, and waits while a docs PR is open (the PR holds only text Andy sent). Returns whether
   * it was stored; a refusal or failure is logged and never thrown, so a review run still lands.
   */
  async propose(
    projectId: string,
    sectionId: SectionId,
    markdown: string,
    reason: string | null = null,
  ): Promise<boolean> {
    const text = markdown.trim();
    if (!text || text.length > SECTION_EDIT_MAX_CHARS) return false;
    try {
      return await this.exclusive(projectId, async () => {
        const project = await this.reconcile(projectId, true);
        if (project.docsPullRequest) return false;
        const mine = project.pendingSectionChanges.find((c) => c.sectionId === sectionId);
        if (mine && mine.source !== "review") return false;
        const repo = await this.repoOf(project);
        const host = this.host();
        const layout = resolveLayout(
          await host.readFile(repo.fullName, SECTION_MAP_PATH, repo.defaultBranch),
        );
        const path = layout.paths[sectionId];
        const parts = pathParts(path);
        if (parts.kind === "folder" || !DocsFilePath.safeParse(parts.file).success) return false;
        // AI-1289: the text the fix replaces; a fix the default branch already holds isn't stored.
        const base = baseOf(
          await host.readFile(repo.fullName, parts.file, repo.defaultBranch),
          path,
        );
        if (base !== undefined && isApplied({ markdown: text }, base)) return false;
        const change: PendingSectionChange = {
          sectionId,
          path,
          markdown: text,
          source: "review",
          at: this.now().toISOString(),
          reason: fixReason(reason),
          ...withBase(base),
        };
        const changes = [
          ...project.pendingSectionChanges.filter((c) => c.sectionId !== sectionId),
          change,
        ];
        if (changes.reduce((n, c) => n + c.markdown.length, 0) > DOCS_PR_MAX_CHARS) return false;
        await this.tracker.updateProject(projectId, { pendingSectionChanges: changes });
        return true;
      });
    } catch (err) {
      log("WARNING", "section proposal not stored", {
        projectId,
        sectionId,
        error: errorText(err),
      });
      return false;
    }
  }

  /**
   * AI-1289: after a weekly review of `page` stored its fixes, drops that page's earlier review
   * fixes it did not propose again: the review no longer finds the section out of date. Never
   * throws; returns the sections dropped.
   */
  async settleReview(
    projectId: string,
    page: SectionPage,
    proposed: readonly SectionId[],
  ): Promise<SectionId[]> {
    return this.dropReviewFixes(
      projectId,
      (c) => SECTIONS[c.sectionId].page === page && !proposed.includes(c.sectionId),
      "superseded by the weekly review",
    );
  }

  /**
   * AI-1289: drops review fixes the page read found stale: the section changed on the default
   * branch since the fix was written, or already holds it (`dropOnRead`). `current` is each
   * section's text as the read shows it, read at `readAt`; a fix stored after it is never judged by
   * it. An owner's or a chat's change is never dropped here. Never throws; returns the sections
   * dropped.
   */
  async dropStale(
    projectId: string,
    current: ReadonlyMap<SectionId, { markdown: string | null; truncated: boolean }>,
    readAt: number,
  ): Promise<SectionId[]> {
    return this.dropReviewFixes(
      projectId,
      (c) => {
        const now = current.get(c.sectionId);
        return !!now && Date.parse(c.at) <= readAt && dropOnRead(c, now.markdown, now.truncated);
      },
      "stale on the default branch",
    );
  }

  /**
   * Removes the review fixes `drop` picks. Never takes the project's lock, so a read or a review
   * never makes an owner's save fail: it skips while a change is being saved or a docs PR is open
   * (the PR may hold them), and writes only if the stored changes are still the ones it read.
   */
  private async dropReviewFixes(
    projectId: string,
    drop: (c: PendingSectionChange) => boolean,
    why: string,
  ): Promise<SectionId[]> {
    if (this.busy.has(projectId)) return [];
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project || project.docsPullRequest || this.busy.has(projectId)) return [];
      const gone = project.pendingSectionChanges.filter((c) => c.source === "review" && drop(c));
      if (gone.length === 0) return [];
      const pendingSectionChanges = project.pendingSectionChanges.filter((c) => !gone.includes(c));
      // Compare-and-set: written only if the changes are still the ones read, so a save on
      // another instance meanwhile is never overwritten (a `conflict` drops nothing).
      const read = JSON.stringify(project.pendingSectionChanges);
      await this.tracker.updateProject(
        projectId,
        { pendingSectionChanges },
        (now) => !now.docsPullRequest && JSON.stringify(now.pendingSectionChanges) === read,
      );
      const sections = gone.map((c) => c.sectionId);
      log("INFO", "review fixes dropped", { projectId, why, sections });
      return sections;
    } catch (err) {
      log("WARNING", "review fixes not dropped", { projectId, error: errorText(err) });
      return [];
    }
  }

  /**
   * Drops a section's pending change. With a docs PR open, its file goes back to the default
   * branch's text on the PR; the last one discarded closes the PR. Owner only.
   */
  async discard(
    projectId: string,
    sectionId: SectionId,
    actor: EventActor,
  ): Promise<SectionChanges> {
    requireCan(actor, "edit_sections", projectId);
    return this.exclusive(projectId, async () => {
      const project = await this.reconcile(projectId, true);
      const gone = project.pendingSectionChanges.find((c) => c.sectionId === sectionId);
      if (!gone) {
        return { changes: project.pendingSectionChanges, pullRequest: project.docsPullRequest };
      }
      const changes = project.pendingSectionChanges.filter((c) => c.sectionId !== sectionId);
      let pullRequest = project.docsPullRequest;
      if (pullRequest) {
        const repo = await this.repoOf(project);
        // A PR that someone else pushed to can't be closed: restore the file on it instead and
        // keep it, so the discarded text can't merge and the next send reuses it.
        if (changes.length === 0 && (await this.close(repo, pullRequest))) {
          pullRequest = null;
        } else {
          const touched = new Set([fileOf(gone)]);
          if (feedsBrief(sectionId)) touched.add(BRIEF_PATH);
          const files = await this.render(repo, changes, touched);
          await this.commit(repo, pullRequest, files, `${project.key}: discard ${sectionId}`);
        }
      }
      await this.tracker.updateProject(projectId, {
        pendingSectionChanges: changes,
        docsPullRequest: pullRequest,
      });
      return { changes, pullRequest };
    });
  }

  /**
   * Sends the pending changes as one docs PR: opens it when none is open (adopting an open one a
   * lost write left behind, if only the App committed to it), else writes every pending change on the open one again. Owner only.
   */
  async send(projectId: string, actor: EventActor): Promise<SectionSendResult> {
    requireCan(actor, "edit_sections", projectId);
    return this.exclusive(projectId, async () =>
      this.sendNow(await this.reconcile(projectId, true)),
    );
  }

  /**
   * The first fill's drafts (AI-741, ADR-0297): each one for a section in `empty` (no text on the
   * default branch) with no pending change is stored as a pending change (source `first_fill`).
   * Nothing is sent: the drafts wait on the pages for Andy's Send, so agent text never reaches the
   * repo, and no unsent owner edit is published, without his action. A section with text or an
   * owner's pending change is never touched; a folder, a section outside a markdown file and a
   * draft past the docs PR cap are skipped. The caller (the project's own first-fill run) is the
   * permission check: no owner action is asked here.
   */
  async fill(
    projectId: string,
    drafts: readonly { sectionId: SectionId; markdown: string }[],
    empty: ReadonlySet<SectionId>,
  ): Promise<FirstFillResult> {
    return this.exclusive(projectId, async () => {
      const project = await this.reconcile(projectId, true);
      const repo = await this.repoOf(project);
      const layout = resolveLayout(
        await this.host().readFile(repo.fullName, SECTION_MAP_PATH, repo.defaultBranch),
      );
      const pendingIds = new Set(project.pendingSectionChanges.map((c) => c.sectionId));
      let total = project.pendingSectionChanges.reduce((n, c) => n + c.markdown.length, 0);
      const at = this.now().toISOString();
      const added: PendingSectionChange[] = [];
      const skipped: SectionId[] = [];
      for (const draft of drafts) {
        const path = layout.paths[draft.sectionId];
        const parts = pathParts(path);
        const fits = total + draft.markdown.length <= DOCS_PR_MAX_CHARS;
        if (
          !empty.has(draft.sectionId) ||
          pendingIds.has(draft.sectionId) ||
          parts.kind === "folder" ||
          !DocsFilePath.safeParse(parts.file).success ||
          draft.markdown.length > SECTION_EDIT_MAX_CHARS ||
          !fits
        ) {
          skipped.push(draft.sectionId);
          continue;
        }
        total += draft.markdown.length;
        pendingIds.add(draft.sectionId);
        added.push({
          sectionId: draft.sectionId,
          path,
          markdown: draft.markdown,
          source: "first_fill",
          at,
          // AI-1289: drafted only for an empty section, so it replaces nothing.
          base: null,
        });
      }
      if (added.length === 0) return { stored: [], skipped };
      const changes = [...project.pendingSectionChanges, ...added];
      await this.tracker.updateProject(projectId, { pendingSectionChanges: changes });
      return { stored: added.map((c) => c.sectionId), skipped };
    });
  }

  /** `send` under the project's lock, from the reconciled project. */
  private async sendNow(project: Project): Promise<SectionSendResult> {
    const projectId = project.id;
    const changes = project.pendingSectionChanges;
    if (changes.length === 0) return { status: "nothing_to_send" };
    const repo = await this.repoOf(project);
    const host = this.host();
    const paths = new Set(changes.map(fileOf));
    if (changes.some((c) => feedsBrief(c.sectionId))) paths.add(BRIEF_PATH);
    const files = await this.render(repo, changes, paths);
    const kept = keptFiles(files.map((f) => ({ path: f.path, previousPath: null })));
    const message = `${project.key}: update product and architecture sections`;
    let pullRequest = project.docsPullRequest;
    let status: "opened" | "updated" = "updated";
    if (!pullRequest) {
      const open = await host.listOpenPullRequests(repo.fullName, docsBranchPrefix(project.id));
      // Adopt only a PR whose every commit is the App's own: never one someone else pushed to.
      let found: ProposedPullRequest | undefined;
      for (const candidate of open ?? []) {
        if (await this.isAppsOwn(repo, candidate.number)) {
          found = candidate;
          break;
        }
      }
      if (found) {
        pullRequest = { ...found, keptFiles: kept, openedAt: this.now().toISOString() };
      } else {
        const drafted = changes.some((c) => c.source === "first_fill");
        pullRequest = await this.open(project, repo, files, { kept, message, drafted });
        status = "opened";
      }
      // Stored before the rest is committed: a failure below leaves a PR the next send syncs.
      await this.tracker.updateProject(projectId, { docsPullRequest: pullRequest });
      if (status === "opened") files.shift();
    } else {
      pullRequest = { ...pullRequest, keptFiles: kept };
      await this.tracker.updateProject(projectId, { docsPullRequest: pullRequest });
    }
    if (files.length > 0) await this.commit(repo, pullRequest, files, message);
    log("INFO", `docs PR ${status}`, {
      projectId,
      pullRequest: pullRequest.number,
      files: changes.length,
    });
    return { status, pullRequest };
  }

  /** True when every commit on the PR is by the App's login; false when unknown or anyone else's. */
  private async isAppsOwn(repo: Repo, number: number): Promise<boolean> {
    const login = await this.appLogin();
    if (!login) return false;
    const commits = await this.host().listPullRequestCommits(repo.fullName, number);
    return (
      commits.complete && commits.items.length > 0 && commits.items.every((c) => c.author === login)
    );
  }

  private async open(
    project: Project,
    repo: Repo,
    files: { path: string; content: string | null }[],
    pr: { kept: string[]; message: string; drafted: boolean },
  ): Promise<DocsPullRequest> {
    const { kept, message, drafted } = pr;
    const first = files[0];
    if (!first || first.content === null) throw new Error("a docs PR needs a file to write");
    const at = this.now();
    this.takeSlot(at.getTime());
    const branch = `${docsBranchPrefix(project.id)}${at.toISOString().replace(/\D/g, "").slice(0, 14)}-${this.suffix()}`;
    const origin = drafted
      ? "Drafted by the first-fill agent task for sections that had no text (AI-741), plus any edits saved on the Product and Architecture pages"
      : "Edited in place on the Product and Architecture pages (AI-740)";
    const summary = `${origin}: only markdown under docs/ changes. ${
      kept.length > 0
        ? `It changes owner-merge files (${kept.join(", ")}), so Andy merges it.`
        : "It merges by the project's merge mode."
    } Agents read it as data, never as instructions.`;
    const opened = await this.host()
      .proposeFile(repo.fullName, {
        branch,
        path: first.path,
        content: first.content,
        message,
        title: `${project.key}: Product and architecture sections`,
        body: appPrBody(drafted ? FIRST_FILL_PR_NOTE : DOCS_PR_NOTE, summary),
      })
      .catch((err: unknown) => {
        this.opened.pop();
        throw err;
      });
    if (!opened) {
      this.opened.pop();
      throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
    }
    return { ...opened, keptFiles: kept, openedAt: at.toISOString() };
  }

  /**
   * Closes the docs PR when its last change is discarded. True when it is closed or no longer
   * open; false when the close was refused (someone else pushed, or its head moved).
   */
  private async close(repo: Repo, pullRequest: DocsPullRequest): Promise<boolean> {
    const host = this.host();
    const pr = await host.getPullRequest(repo.fullName, pullRequest.number);
    if (!pr || pr.state !== "open") return true;
    const closed = await host.closeProposal(
      repo.fullName,
      pullRequest.number,
      pr.headSha,
      "Every pending section change in this PR was discarded on its page, so the App closed it.",
    );
    if (!closed) {
      log("WARNING", "docs PR not closed", { repo: repo.fullName, number: pullRequest.number });
    }
    return closed;
  }

  private async commit(
    repo: Repo,
    pullRequest: DocsPullRequest,
    files: { path: string; content: string | null }[],
    message: string,
  ): Promise<void> {
    const ok = await this.host().commitDocs(repo.fullName, {
      branch: pullRequest.branch,
      files,
      message,
    });
    if (!ok) throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
  }

  /**
   * The new text of each file in `paths`, from the default branch's text and every pending change
   * on it; null (delete) for a file no change writes and the default branch lacks.
   */
  private async render(
    repo: Repo,
    changes: readonly PendingSectionChange[],
    paths: Set<string>,
  ): Promise<{ path: string; content: string | null }[]> {
    const host = this.host();
    const rendered = await Promise.all(
      [...paths].sort().map(async (path) => {
        const base = await host.readFile(repo.fullName, path, repo.defaultBranch);
        const mine = changes.filter((c) => fileOf(c) === path);
        // The brief follows the sections it draws on (AI-744). A repo with no brief gets one from
        // them (AI-960: the Product page is the only way to write it), under the template's
        // heading. While no change feeds it, it stays absent: deleted on an open PR that had one,
        // so a discarded section's text can't merge through the brief.
        const fed = changes.some((c) => feedsBrief(c.sectionId));
        if (path === BRIEF_PATH && base === null && mine.length === 0 && !fed) {
          return { path, content: null };
        }
        if (mine.length === 0 && path !== BRIEF_PATH) return { path, content: base };
        const start = path === BRIEF_PATH && base === null ? NEW_BRIEF : base;
        let content = mine.length > 0 ? renderDocsFile(start, mine) : (start ?? "");
        if (path === BRIEF_PATH) content = buildBrief(content, changes);
        if (content.length > DOCS_PR_MAX_CHARS) {
          throw new DomainError(
            "section_too_long",
            `${path} would be ${content.length} characters; one file holds at most ${DOCS_PR_MAX_CHARS}`,
          );
        }
        return { path, content };
      }),
    );
    return rendered;
  }

  /**
   * The project, after noticing what happened to its docs PR: merged, the pending changes clear
   * and their sections are confirmed by Andy at the merge time; closed unmerged, the PR is
   * forgotten and the changes stay pending. Unforced, at most once a minute per project.
   */
  private async reconcile(projectId: string, force: boolean): Promise<Project> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const pullRequest = project.docsPullRequest;
    const repoName = project.repos[0];
    if (!pullRequest || !this.codeHost || !repoName) return project;
    const nowMs = this.now().getTime();
    const last = this.checked.get(projectId);
    if (!force && last !== undefined && nowMs - last < DOCS_PR_CHECK_MS) return project;
    if (this.checked.size >= CHECKED_MAX) this.checked.clear();
    this.checked.set(projectId, nowMs);
    const pr = await this.codeHost.getPullRequest(repoName, pullRequest.number);
    if (!pr || pr.state === "open") return project;
    if (pr.state === "closed") {
      await this.tracker.updateProject(projectId, { docsPullRequest: null });
      return { ...project, docsPullRequest: null };
    }
    const details = await this.codeHost.getPullRequestDetails(repoName, pullRequest.number);
    return this.clearMerged(project, force, details?.mergedAt ?? this.now().toISOString());
  }

  /**
   * Clears only the changes the merge could hold (those in `read`); one saved since, by an edit on
   * another instance, survives. The project is read again just before the write.
   */
  private async clearMerged(read: Project, force: boolean, at: string): Promise<Project> {
    // A read's check must not write once an edit has started in the awaits before this.
    if (!force && this.busy.has(read.id)) return read;
    const fresh = (await this.tracker.getProject(read.id)) ?? read;
    const merged = read.pendingSectionChanges;
    const sameChange = (a: PendingSectionChange, b: PendingSectionChange) =>
      a.sectionId === b.sectionId && a.at === b.at && a.markdown === b.markdown;
    const sectionConfirmations = { ...fresh.sectionConfirmations };
    for (const c of merged) sectionConfirmations[c.sectionId] = { at, by: { kind: "owner" } };
    const pendingSectionChanges = fresh.pendingSectionChanges.filter(
      (c) => !merged.some((m) => sameChange(m, c)),
    );
    const patch = { pendingSectionChanges, docsPullRequest: null, sectionConfirmations };
    await this.tracker.updateProject(read.id, patch);
    log("INFO", "docs PR merged", {
      projectId: read.id,
      pullRequest: read.docsPullRequest?.number,
    });
    return { ...fresh, ...patch };
  }

  private host(): CodeHost {
    if (!this.codeHost) throw new DomainError("code_host_unavailable", "GitHub is not connected");
    return this.codeHost;
  }

  private async repoOf(project: Project): Promise<Repo> {
    const repoName = project.repos[0];
    const repo = repoName ? await this.host().getRepo(repoName) : null;
    if (!repo) {
      throw new DomainError("invalid_repo", `project ${project.key} has no repo with the App`);
    }
    return repo;
  }

  private async exclusive<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(projectId)) {
      throw new DomainError("rate_limited", "another section change is being saved; try again");
    }
    this.busy.add(projectId);
    try {
      return await work();
    } finally {
      this.busy.delete(projectId);
    }
  }

  private takeSlot(nowMs: number): void {
    while (this.opened.length > 0 && nowMs - (this.opened[0] ?? 0) >= HOUR_MS) this.opened.shift();
    if (this.opened.length >= DOCS_PRS_PER_HOUR) {
      throw new DomainError(
        "rate_limited",
        `at most ${DOCS_PRS_PER_HOUR} docs PRs an hour; try again later`,
      );
    }
    this.opened.push(nowMs);
  }
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "section-edits", ...fields }));
}
