import {
  WorkTrackerError,
  type BriefFound,
  type CodeHost,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import { BRIEF_PATH } from "./brief-render";
import { parseBrief } from "./brief-parse";
import { requireCan } from "./permissions";

/**
 * The brief on the default branch, or why there is none to read. `noBrief` (AI-590): the repo was
 * read and has no brief, as opposed to a read that failed.
 */
export type MergedBrief = { text: string } | { problem: string; noBrief?: true };

/** Whether the brief is on the default branch, for the setup path (AI-373). */
export type BriefStatus =
  { readable: true; onDefaultBranch: boolean } | { readable: false; problem: string };
/**
 * How long a brief status read is reused per project and instance (ADR-0028): each read costs
 * up to two code-host calls, and the setup page polls. A merged brief shows within a minute.
 */
export const BRIEF_STATUS_CACHE_MS = 60_000;
/** Projects whose status is cached per instance; past it the cache starts over. */
const BRIEF_STATUS_CACHE_MAX = 200;

/**
 * The brief for MCP `read_brief` (AI-484): the file on the default branch and its answers read
 * back. Unreadable with the reason when there is no repo or GitHub isn't connected.
 */
export type BriefCurrent =
  | { readable: false; problem: string }
  | {
      readable: true;
      repo: string;
      defaultBranch: string;
      /** The file's text; null when the brief isn't on the default branch yet. */
      markdown: string | null;
      answers: BriefFound | null;
      /** The answers render back to this very file. */
      exact: boolean;
    };

/** No brief on the default branch yet: the Product page writes it (AI-960). */
const NO_BRIEF =
  "the brief isn't on the default branch yet: write it on the Product page and send it";

/**
 * Reads the project brief, `docs/product/brief.md` (ADR-0053). The Product page writes it through
 * its docs PR (AI-744, AI-960); this service only reads it.
 */
export class BriefService {
  /** `status` answers per project, so polling can't multiply code-host reads (ADR-0028). */
  private readonly statusCache = new Map<string, { at: number; status: BriefStatus }>();
  /** `current` answers per project, cached as `status` is (ADR-0028). */
  private readonly currentCache = new Map<string, { at: number; current: BriefCurrent }>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date,
  ) {}

  /**
   * The brief on the default branch (AI-432: the plan chat reads it), or why there is none to
   * read. Two code-host reads, uncached: callers are capped (one chat turn each). No actor check:
   * the caller's own rule applies.
   */
  async merged(projectId: string): Promise<MergedBrief> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    if (!this.codeHost) return { problem: "GitHub is not connected" };
    const repoName = project.repos[0];
    if (!repoName) return { problem: `project ${project.key} has no repo` };
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return { problem: `the App isn't installed on ${repoName}` };
      const text = await this.codeHost.readFile(repo.fullName, BRIEF_PATH, repo.defaultBranch);
      if (text === null || text.trim() === "") return { problem: NO_BRIEF, noBrief: true };
      return { text };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }

  /**
   * The brief for MCP `read_brief` (AI-484): the file on the default branch and its answers read
   * back. Owner only. At most two code-host reads, reused for BRIEF_STATUS_CACHE_MS.
   */
  async current(projectId: string, actor: EventActor): Promise<BriefCurrent> {
    requireCan(actor, "submit_brief", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const nowMs = this.now().getTime();
    const cached = this.currentCache.get(projectId);
    if (cached && nowMs - cached.at < BRIEF_STATUS_CACHE_MS) return cached.current;
    const current = await this.readCurrent(project);
    if (this.currentCache.size >= BRIEF_STATUS_CACHE_MAX) this.currentCache.clear();
    this.currentCache.set(projectId, { at: nowMs, current });
    return current;
  }

  private async readCurrent(project: {
    id: string;
    key: string;
    repos: string[];
  }): Promise<BriefCurrent> {
    if (!this.codeHost) return { readable: false, problem: "GitHub is not connected" };
    const repoName = project.repos[0];
    if (!repoName) return { readable: false, problem: `project ${project.key} has no repo` };
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return { readable: false, problem: `the App isn't installed on ${repoName}` };
      const markdown = await this.codeHost.readFile(repo.fullName, BRIEF_PATH, repo.defaultBranch);
      const parsed = markdown === null ? null : parseBrief(markdown);
      return {
        readable: true,
        repo: repo.fullName,
        defaultBranch: repo.defaultBranch,
        markdown,
        answers: parsed?.answers ?? null,
        exact: parsed?.exact ?? false,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "brief read failed",
          component: "brief",
          projectId: project.id,
          error: message,
        }),
      );
      return { readable: false, problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }

  /**
   * The brief's state for the setup path (AI-373): whether `docs/product/brief.md` is on the
   * default branch. Owner only. A repo that can't be read is reported, never read as "no brief".
   */
  async status(projectId: string, actor: EventActor): Promise<BriefStatus> {
    requireCan(actor, "submit_brief", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const nowMs = this.now().getTime();
    const cached = this.statusCache.get(projectId);
    if (cached && nowMs - cached.at < BRIEF_STATUS_CACHE_MS) return cached.status;
    const status = await this.readStatus(projectId, project);
    if (this.statusCache.size >= BRIEF_STATUS_CACHE_MAX) this.statusCache.clear();
    this.statusCache.set(projectId, { at: nowMs, status });
    return status;
  }

  /** At most two code-host reads: the repo and the brief. */
  private async readStatus(
    projectId: string,
    project: { key: string; repos: string[] },
  ): Promise<BriefStatus> {
    if (!this.codeHost) return { readable: false, problem: "GitHub is not connected" };
    const repoName = project.repos[0];
    if (!repoName) return { readable: false, problem: `project ${project.key} has no repo` };
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return { readable: false, problem: `the App isn't installed on ${repoName}` };
      const brief = await this.codeHost.readFile(repo.fullName, BRIEF_PATH, repo.defaultBranch);
      return { readable: true, onDefaultBranch: brief !== null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "brief status read failed",
          component: "brief",
          projectId,
          error: message,
        }),
      );
      // Clipped, as the setup checklist clips code-host errors; the full text is in the log.
      return { readable: false, problem: `couldn't read ${repoName}: ${message.slice(0, 200)}` };
    }
  }
}
