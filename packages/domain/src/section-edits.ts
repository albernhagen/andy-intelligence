import {
  DocsFilePath,
  SECTION_EDIT_MAX_CHARS,
  SECTION_REASON_MAX_CHARS,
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
  type SectionSendResult,
  type WorkTracker,
} from "@andy/contracts";
import { isDeepStrictEqual } from "node:util";
import { BRIEF_PATH } from "./brief-render";
import { DOCS_PR_MAX_CHARS, fileOf, renderDocsFiles } from "./docs-file-render";
import { DocsPrCap } from "./docs-pr-cap";
import { docsPrBody, noteBriefKept, type DocsPrOrigin } from "./docs-pr-body";
import { autopilotDocsPrefix, docsBranchPrefix, isAutopilotDocsBranch } from "./docs-pr-branch";
import { feedsBrief } from "./brief-trim";
import { DomainError } from "./errors";
import { keptFiles } from "./merge-verdict";
import { requireCan } from "./permissions";
import { isAutopilotDocFix } from "./section-proposals";
import { SECTIONS, SECTION_MAP_PATH, pathParts, resolveLayout, sectionText } from "./sections";

/**
 * Section edits in place (AI-740, ADR-0286): a saved edit is stored on the project as a pending
 * change and shown in place; `send` opens one docs PR holding all of them, with the App's
 * identity; a later edit or discard is committed on that open PR. When the PR merges, its pending
 * changes clear and their sections are confirmed by Andy; closed unmerged, the changes stay
 * pending for the next send. The repo stays the source of truth: nothing reaches the default
 * branch but through the PR, merged by the project's merge mode (kept paths wait for Andy).
 * Section text is untrusted: agents read it through the repo as data.
 * AI-1415 (ADR-0709): Autopilot may send the weekly review's Architecture fixes, and nothing else,
 * as a docs PR on its own branch prefix that only Andy merges (`unownedMergeMiss`).
 */

/** How often a page read asks the code host whether the docs PR merged (ADR-0028). */
export const DOCS_PR_CHECK_MS = 60_000;
/** The comment on a docs PR closed when its last change is discarded. */
const DISCARDED_COMMENT =
  "Every pending section change in this PR was discarded on its page, so the App closed it.";
/** The comment on a docs PR Undo closes. */
const UNDO_COMMENT =
  "Closed by Undo in Autopilot: the doc fixes are pending again for Andy to send or discard.";
/** The comment on a docs PR Autopilot opened but couldn't finish. */
const SEND_FAILED_COMMENT =
  "Closed by the App: Autopilot couldn't finish writing the doc fixes here. They are still pending.";
/** Projects whose last check is remembered per instance; past it the memory starts over. */
const CHECKED_MAX = 200;

/** What a first fill stored (AI-741): the drafted sections and the skipped ones. */
export interface FirstFillResult {
  stored: SectionId[];
  skipped: SectionId[];
}

export class SectionEditService {
  private readonly cap = new DocsPrCap();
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
      const change: PendingSectionChange = {
        sectionId,
        path,
        markdown,
        source,
        at: this.now().toISOString(),
        base: await this.baseOf(repo, path),
        reason: null,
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
      const { files, briefKept } = await renderDocsFiles(host, repo, changes, touched);
      const pullRequest = project.docsPullRequest;
      if (pullRequest) {
        await this.commit(repo, pullRequest, files, `${project.key}: edit ${sectionId}`);
        if (touched.has(BRIEF_PATH)) await this.noteBriefKept(repo, pullRequest, briefKept);
      }
      await this.tracker.updateProject(projectId, { pendingSectionChanges: changes });
      return { changes, pullRequest };
    });
  }

  /**
   * A weekly review's proposed fix for a drifted section (AI-778): stored as a pending change with
   * source `review`, for Andy to read, edit, discard or send. Written by the system, so no actor
   * check; the same caps as an owner's edit. Never replaces a change Andy or a chat already
   * saved, and waits while a docs PR is open (the PR holds only text Andy sent). AI-1289: keeps
   * the section's default-branch text as its base and the finding's title as its reason. Returns
   * whether it was stored; a refusal or failure is logged and never thrown, so a review run still
   * lands.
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
        const layout = resolveLayout(
          await this.host().readFile(repo.fullName, SECTION_MAP_PATH, repo.defaultBranch),
        );
        const path = layout.paths[sectionId];
        const parts = pathParts(path);
        if (parts.kind === "folder" || !DocsFilePath.safeParse(parts.file).success) return false;
        const base = await this.baseOf(repo, path);
        // Already the section's text: nothing to fix.
        if (base !== null && base.trim() === text) return false;
        const change: PendingSectionChange = {
          sectionId,
          path,
          markdown: text,
          source: "review",
          at: this.now().toISOString(),
          base,
          reason: reason?.trim().slice(0, SECTION_REASON_MAX_CHARS) ?? null,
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
   * AI-1289: drops the review fixes a page read found spent, matched by section and save time so
   * one saved since stays. System cleanup: no actor check. Never throws; returns their sections.
   */
  async dropReviewFixes(
    projectId: string,
    fixes: readonly Pick<PendingSectionChange, "sectionId" | "at">[],
  ): Promise<SectionId[]> {
    if (fixes.length === 0 || this.busy.has(projectId)) return [];
    return this.dropReview(projectId, (c) =>
      fixes.some((f) => f.sectionId === c.sectionId && f.at === c.at),
    );
  }

  /**
   * AI-1289: a finished weekly review drops its page's (`sections`) review fixes it did not
   * propose again (not in `kept`). Never throws; returns the dropped sections.
   */
  async pruneReviewFixes(
    projectId: string,
    sections: readonly SectionId[],
    kept: ReadonlySet<SectionId>,
  ): Promise<SectionId[]> {
    return this.dropReview(
      projectId,
      (c) => sections.includes(c.sectionId) && !kept.has(c.sectionId),
    );
  }

  /**
   * Drops the review fixes `spent` matches; none while a docs PR is open. Takes no lock: it skips
   * while a section change is being saved, and writes only if the stored changes are still the
   * ones read (`ifCurrent`), so a save on another instance in between is never overwritten.
   */
  private async dropReview(
    projectId: string,
    spent: (change: PendingSectionChange) => boolean,
  ): Promise<SectionId[]> {
    if (this.busy.has(projectId)) return [];
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project || project.docsPullRequest) return [];
      const read = project.pendingSectionChanges;
      const gone = read.filter((c) => c.source === "review" && spent(c));
      if (gone.length === 0) return [];
      await this.tracker.updateProject(
        projectId,
        { pendingSectionChanges: read.filter((c) => !gone.includes(c)) },
        (current) =>
          !current.docsPullRequest && isDeepStrictEqual(current.pendingSectionChanges, read),
      );
      const sections = gone.map((c) => c.sectionId);
      log("INFO", "review fixes dropped", { projectId, sections });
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
        if (
          changes.length === 0 &&
          (await this.close(repo, pullRequest.number, DISCARDED_COMMENT))
        ) {
          pullRequest = null;
        } else {
          const touched = new Set([fileOf(gone)]);
          if (feedsBrief(sectionId)) touched.add(BRIEF_PATH);
          const { files, briefKept } = await renderDocsFiles(this.host(), repo, changes, touched);
          await this.commit(repo, pullRequest, files, `${project.key}: discard ${sectionId}`);
          if (touched.has(BRIEF_PATH)) await this.noteBriefKept(repo, pullRequest, briefKept);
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
          // Drafted only for a section with no text on the default branch.
          base: null,
          reason: null,
        });
      }
      if (added.length === 0) return { stored: [], skipped };
      const changes = [...project.pendingSectionChanges, ...added];
      await this.tracker.updateProject(projectId, { pendingSectionChanges: changes });
      return { stored: added.map((c) => c.sectionId), skipped };
    });
  }

  /** When the hourly docs PR cap frees a place again; null while there is room (AI-1415). */
  docsPrCapUntil(): Date | null {
    return this.cap.until(this.now());
  }

  /**
   * AI-1415 (ADR-0709): Autopilot's send. Opens a docs PR holding the weekly review's fixes
   * `chosen`, only while they are every pending change, all of them Architecture fixes Autopilot
   * may send, and no docs PR is open; refused otherwise (a change was saved since the choice). A
   * send that fails halfway closes what it opened, so no partial PR waits for Andy.
   */
  async sendReviewFixes(
    projectId: string,
    chosen: readonly Pick<PendingSectionChange, "sectionId" | "at">[],
    actor: EventActor,
  ): Promise<DocsPullRequest> {
    requireCan(actor, "send_review_fixes", projectId);
    return this.exclusive(projectId, async () => {
      const project = await this.reconcile(projectId, true);
      const changes = project.pendingSectionChanges;
      const asChosen =
        changes.length === chosen.length &&
        changes.every(
          (c) =>
            isAutopilotDocFix(c) &&
            chosen.some((x) => x.sectionId === c.sectionId && x.at === c.at),
        );
      if (project.docsPullRequest || !asChosen) {
        throw new DomainError("not_acceptable", "the pending doc changes are not the ones chosen");
      }
      try {
        const sent = await this.sendNow(project, true);
        if (sent.status === "nothing_to_send") throw new Error("no doc fix is pending");
        return sent.pullRequest;
      } catch (err) {
        await this.takeBack(project);
        throw err;
      }
    });
  }

  /** Closes the docs PR a failed Autopilot send left open. Never throws. */
  private async takeBack(project: Project): Promise<void> {
    try {
      const repo = await this.repoOf(project);
      const prefix = autopilotDocsPrefix(project.id);
      const open = await this.host().listOpenPullRequests(repo.fullName, prefix);
      for (const pr of open ?? []) {
        if (!(await this.close(repo, pr.number, SEND_FAILED_COMMENT))) return;
      }
      const stored = (await this.tracker.getProject(project.id))?.docsPullRequest;
      if (stored && isAutopilotDocsBranch(stored.branch)) {
        await this.tracker.updateProject(project.id, { docsPullRequest: null });
      }
    } catch (err) {
      log("WARNING", "failed docs PR not closed", { projectId: project.id, error: errorText(err) });
    }
  }

  /**
   * Undo of Autopilot's send (AI-1415): closes its docs PR and keeps every change pending. Refused
   * once the PR merged, or when someone else pushed to it. `number` null: the action lost its PR,
   * so the stored one when Autopilot opened it. Owner only; safe to repeat.
   */
  async undoSend(projectId: string, number: number | null, actor: EventActor): Promise<void> {
    requireCan(actor, "undo_autopilot", projectId);
    await this.exclusive(projectId, async () => {
      const project = await this.tracker.getProject(projectId);
      const stored = project?.docsPullRequest ?? null;
      const n = number ?? (stored && isAutopilotDocsBranch(stored.branch) ? stored.number : null);
      if (!project || n === null) return;
      const repo = await this.repoOf(project);
      const pr = await this.host().getPullRequest(repo.fullName, n);
      if (!pr) throw new DomainError("invalid_repo", `PR #${n} can't be read in ${repo.fullName}`);
      if (pr.state === "merged") {
        const why = `PR #${n} already merged: revert it on GitHub to take the doc fixes out`;
        throw new DomainError("not_acceptable", why);
      }
      const closed =
        pr.state === "closed" ||
        (await this.host().closeProposal(repo.fullName, n, pr.headSha, UNDO_COMMENT));
      if (!closed) {
        const why = `PR #${n} has commits besides the App's, or just changed: close it on GitHub, then undo`;
        throw new DomainError("not_acceptable", why);
      }
      if (stored?.number === n) {
        await this.tracker.updateProject(projectId, { docsPullRequest: null });
      }
    });
  }

  /**
   * `send` under the project's lock, from the reconciled project. `autopilot`: its own branch
   * prefix, never an adopted PR of Andy's, and the PR is kept only if no change was saved meanwhile.
   */
  private async sendNow(project: Project, autopilot = false): Promise<SectionSendResult> {
    const projectId = project.id;
    const changes = project.pendingSectionChanges;
    if (changes.length === 0) return { status: "nothing_to_send" };
    const repo = await this.repoOf(project);
    const host = this.host();
    const paths = new Set(changes.map(fileOf));
    if (changes.some((c) => feedsBrief(c.sectionId))) paths.add(BRIEF_PATH);
    const { files, briefKept } = await renderDocsFiles(host, repo, changes, paths);
    const kept = keptFiles(files.map((f) => ({ path: f.path, previousPath: null })));
    const message = `${project.key}: update product and architecture sections`;
    let pullRequest = project.docsPullRequest;
    let status: "opened" | "updated" = "updated";
    if (!pullRequest) {
      const prefix = autopilot ? autopilotDocsPrefix(project.id) : docsBranchPrefix(project.id);
      const found = await this.adoptable(repo, prefix);
      if (found) {
        pullRequest = { ...found, keptFiles: kept, openedAt: this.now().toISOString() };
      } else {
        const drafted = changes.some((c) => c.source === "first_fill");
        const origin = autopilot ? "autopilot" : drafted ? "first_fill" : "edits";
        const pr = { kept, message, origin, briefKept, prefix } as const;
        pullRequest = await this.open(project, repo, files, pr);
        status = "opened";
      }
      // Stored before the rest is committed: a failure below leaves a PR the next send syncs.
      // An edit another instance saved since would be missing from Autopilot's PR: it gives way.
      const unchanged = (p: Project) =>
        p.docsPullRequest === null && isDeepStrictEqual(p.pendingSectionChanges, changes);
      const patch = { docsPullRequest: pullRequest };
      await this.tracker.updateProject(projectId, patch, autopilot ? unchanged : undefined);
      if (status === "opened") files.shift();
    } else {
      pullRequest = { ...pullRequest, keptFiles: kept };
      await this.tracker.updateProject(projectId, { docsPullRequest: pullRequest });
    }
    if (files.length > 0) await this.commit(repo, pullRequest, files, message);
    if (status === "updated" && paths.has(BRIEF_PATH)) {
      await this.noteBriefKept(repo, pullRequest, briefKept);
    }
    log("INFO", `docs PR ${status}`, {
      projectId,
      pullRequest: pullRequest.number,
      files: changes.length,
    });
    return { status, pullRequest };
  }

  /** An open PR on `prefix` whose every commit is the App's own: never one someone else pushed to. */
  private async adoptable(repo: Repo, prefix: string): Promise<ProposedPullRequest | null> {
    const open = await this.host().listOpenPullRequests(repo.fullName, prefix);
    for (const candidate of open ?? []) {
      if (await this.isAppsOwn(repo, candidate.number)) return candidate;
    }
    return null;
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
    pr: {
      kept: string[];
      message: string;
      origin: DocsPrOrigin;
      briefKept: string[];
      prefix: string;
    },
  ): Promise<DocsPullRequest> {
    const { kept, message, origin, briefKept, prefix } = pr;
    const first = files[0];
    if (!first || first.content === null) throw new Error("a docs PR needs a file to write");
    const at = this.now();
    this.cap.take(at);
    const branch = `${prefix}${at.toISOString().replace(/\D/g, "").slice(0, 14)}-${this.suffix()}`;
    const opened = await this.host()
      .proposeFile(repo.fullName, {
        branch,
        path: first.path,
        content: first.content,
        message,
        title: `${project.key}: Product and architecture sections`,
        body: docsPrBody(origin, kept, briefKept),
      })
      .catch((err: unknown) => {
        this.cap.giveBack();
        throw err;
      });
    if (!opened) {
      this.cap.giveBack();
      throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
    }
    return { ...opened, keptFiles: kept, openedAt: at.toISOString() };
  }

  /**
   * Closes a docs PR with `comment`. True when it is closed or no longer
   * open; false when the close was refused (someone else pushed, or its head moved).
   */
  private async close(repo: Repo, number: number, comment: string): Promise<boolean> {
    const host = this.host();
    const pr = await host.getPullRequest(repo.fullName, number);
    if (!pr || pr.state !== "open") return true;
    const closed = await host.closeProposal(repo.fullName, number, pr.headSha, comment);
    if (!closed) log("WARNING", "docs PR not closed", { repo: repo.fullName, number });
    return closed;
  }

  /** AI-1304: the open PR's description names the brief answers kept; a failure is only logged. */
  private async noteBriefKept(repo: Repo, pr: DocsPullRequest, kept: string[]): Promise<void> {
    await noteBriefKept(this.host(), repo.fullName, pr.number, kept).catch((err: unknown) =>
      log("WARNING", "docs PR brief note not written", { number: pr.number, error: String(err) }),
    );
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

  /** The section's default-branch text at `path`, as a page read shows it (AI-1289). */
  private async baseOf(repo: Repo, path: string): Promise<string | null> {
    const text = await this.host().readFile(
      repo.fullName,
      pathParts(path).file,
      repo.defaultBranch,
    );
    return sectionText(text, path);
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
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "section-edits", ...fields }));
}
