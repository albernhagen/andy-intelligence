import type { DocFixSend, DocsPullRequest, Project, WorkTracker } from "@andy/contracts";
import { isDeepStrictEqual } from "node:util";
import { autopilotDocsPrefix, isAutopilotDocsBranch } from "./docs-pr-branch";
import type { DocsPrCap } from "./docs-pr-cap";
import { docsErrorText, logDocs, type DocsRepo } from "./docs-repo";
import { DomainError } from "./errors";
import { mayHoldPrivateText } from "./private-text";
import { isSpentReviewFix } from "./sections";

/**
 * AI-1415 (ADR-0709): what keeps Autopilot's sends of review fixes whole. `Project.docFixSend` is
 * set before the docs PR opens and cleared once every file is on it, so a send that fails or is cut
 * off is known: its partial PR is closed and its fixes are left to Andy, never tried in a loop.
 */

/** The comment on a docs PR Undo closes. */
const UNDO_COMMENT =
  "Closed by Undo in Autopilot: the doc fixes are pending again for Andy to send or discard.";
/** The comment on a docs PR Autopilot opened but couldn't finish. */
const SEND_FAILED_COMMENT =
  "Closed by the App: Autopilot couldn't finish writing the doc fixes here. They are still pending.";
/**
 * How long Autopilot's send may stay `sending`: it takes seconds, so past this it was cut off, or
 * its cleanup failed, and the next check closes the partial PR it left.
 */
export const DOC_FIX_SEND_MS = 10 * 60_000;

/** Whether Autopilot's send of review fixes began long enough ago that nothing is finishing it. */
export const cutOff = (p: Pick<Project, "docFixSend">, now: Date): boolean =>
  p.docFixSend?.status === "sending" &&
  now.getTime() - Date.parse(p.docFixSend.at) >= DOC_FIX_SEND_MS;

/** The patch that marks a send in flight failed, once its PR is closed; nothing for no send. */
export const stopped = (p: Pick<Project, "docFixSend">): { docFixSend?: DocFixSend } =>
  p.docFixSend?.status === "sending" ? { docFixSend: { ...p.docFixSend, status: "failed" } } : {};

export class DocFixSends {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "updateProject">,
    private readonly docs: DocsRepo,
    private readonly cap: DocsPrCap,
    private readonly now: () => Date,
  ) {}

  /**
   * Compares each fix with its section's text on the default branch now: the page read before a
   * send may be a minute old. Drops the outgrown ones and refuses, so the next pass sends the rest.
   */
  async refuseSpent(project: Project): Promise<void> {
    const repo = await this.docs.repoOf(project);
    const read = project.pendingSectionChanges;
    const now = await Promise.all(read.map((c) => this.docs.baseOf(repo, c.path)));
    const kept = read.filter((c, i) => !isSpentReviewFix(c, now[i] ?? null));
    if (kept.length === read.length) return;
    await this.tracker.updateProject(
      project.id,
      { pendingSectionChanges: kept },
      (p) => !p.docsPullRequest && isDeepStrictEqual(p.pendingSectionChanges, read),
    );
    throw new DomainError("not_acceptable", "a section changed since its fix was written");
  }

  /**
   * AI-1463 (ADR-0729): opening the PR publishes its text, so it is checked first. True: something
   * may be private; the fixes saved up to the newest one are kept on the project as held, so
   * "Why you" says so and they aren't tried again. A read that fails throws: nothing is sent.
   */
  async holdPrivate(project: Project): Promise<boolean> {
    const repo = await this.docs.repoOf(project);
    const changes = project.pendingSectionChanges;
    const read = (file: string) =>
      this.docs.host().readFile(repo.fullName, file, repo.defaultBranch);
    if (!(await mayHoldPrivateText(changes, read))) return false;
    const newest = changes.reduce((max, c) => (c.at > max ? c.at : max), "");
    await this.tracker.updateProject(project.id, { docFixesPrivateAt: newest }, (p) =>
      isDeepStrictEqual(p.pendingSectionChanges, changes),
    );
    return true;
  }

  /** `takeBack`, its failure only logged: the send stays `sending`, so a later check retries it. */
  async recover(projectId: string): Promise<void> {
    try {
      await this.takeBack(projectId);
    } catch (err) {
      logDocs("WARNING", "failed docs PR not closed", { projectId, error: docsErrorText(err) });
    }
  }

  /**
   * Closes the docs PR an unfinished Autopilot send left open, then marks the send failed. Does
   * nothing when none began. The mark stays `sending` while a PR can't be closed.
   */
  private async takeBack(projectId: string): Promise<void> {
    const project = await this.tracker.getProject(projectId);
    const send = project?.docFixSend;
    if (!project || send?.status !== "sending") return;
    const repo = await this.docs.repoOf(project);
    const open = await this.docs
      .host()
      .listOpenPullRequests(repo.fullName, autopilotDocsPrefix(projectId));
    if (!open) throw new Error(`the open PRs of ${repo.fullName} can't be read`);
    const stored = project.docsPullRequest;
    // A PR Andy sent meanwhile on another instance is not the send's.
    const own = stored !== null && isAutopilotDocsBranch(stored.branch);
    const numbers = new Set(open.map((pr) => pr.number));
    if (own) numbers.add(stored.number);
    for (const n of numbers) {
      if (!(await this.docs.close(repo, n, SEND_FAILED_COMMENT))) return;
    }
    await this.tracker.updateProject(
      projectId,
      { docsPullRequest: own ? null : stored, ...stopped(project) },
      (p) => isDeepStrictEqual(p.docFixSend, send) && p.docsPullRequest?.number === stored?.number,
    );
  }

  /**
   * Undo under the project's lock: closes the docs PR `number`. Null: the action has no PR, so the
   * stored one when Autopilot opened it; with none stored either, refused while the send that began
   * at `at` may still be opening it.
   */
  async undo(
    project: Project,
    { number, at }: { number: number | null; at: string },
  ): Promise<void> {
    const stored = project.docsPullRequest;
    const n = number ?? (stored && isAutopilotDocsBranch(stored.branch) ? stored.number : null);
    if (n === null) return this.undoUnopened(project, at);
    const repo = await this.docs.repoOf(project);
    const pr = await this.docs.host().getPullRequest(repo.fullName, n);
    if (!pr) throw new DomainError("invalid_repo", `PR #${n} can't be read in ${repo.fullName}`);
    if (pr.state === "merged") {
      const why = `PR #${n} already merged: revert it on GitHub to take the doc fixes out`;
      throw new DomainError("not_acceptable", why);
    }
    const closed =
      pr.state === "closed" ||
      (await this.docs.host().closeProposal(repo.fullName, n, pr.headSha, UNDO_COMMENT));
    if (!closed) {
      const why = `PR #${n} has commits besides the App's, or just changed: close it on GitHub, then undo`;
      throw new DomainError("not_acceptable", why);
    }
    if (stored?.number === n) {
      const patch = { docsPullRequest: null, ...stopped(project) };
      await this.tracker.updateProject(project.id, patch);
    }
  }

  /** Undo of a send with no PR known: nothing to close once it failed or was cut off. */
  private async undoUnopened(project: Project, at: string): Promise<void> {
    const send = project.docFixSend;
    if (send?.status === "failed" && send.at >= at) return;
    if (this.now().getTime() - Date.parse(at) < DOC_FIX_SEND_MS) {
      const why = "the docs PR is still being opened: press Undo again in a few minutes";
      throw new DomainError("not_acceptable", why);
    }
    await this.takeBack(project.id);
  }

  /**
   * Autopilot is about to open its docs PR: kept on the project first, so a send that fails or is
   * cut off is known, whatever it left. Refused at the hourly cap, before anything is kept.
   */
  async markSending(project: Project): Promise<void> {
    this.cap.check(this.now());
    await this.tracker.updateProject(
      project.id,
      { docFixSend: { at: this.now().toISOString(), status: "sending" } },
      (p) =>
        p.docsPullRequest === null &&
        p.docFixSend?.status !== "sending" &&
        isDeepStrictEqual(p.pendingSectionChanges, project.pendingSectionChanges),
    );
  }

  /**
   * Every file is on the PR. Autopilot's send is over only if the project still has that PR (Undo
   * may have closed it); Andy's own send of a partial PR completes it.
   */
  async markSent(project: Project, pr: DocsPullRequest, autopilot: boolean): Promise<void> {
    const completes = project.docFixSend?.status === "sending" && isAutopilotDocsBranch(pr.branch);
    if (!autopilot && !completes) return;
    await this.tracker.updateProject(
      project.id,
      { docFixSend: null },
      autopilot ? (p) => p.docsPullRequest?.number === pr.number : undefined,
    );
  }
}
