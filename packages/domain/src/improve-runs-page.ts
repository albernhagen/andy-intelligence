import {
  IMPROVE_RUN_READ_LIMITS,
  WorkTrackerError,
  type ImproveRun,
  type ImproveRunStore,
  type ImproveRunView,
  type Project,
  type ProjectImproveRuns,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Improve runs under Insights and in MCP (AI-1119): what each weekly Improve run (AI-1117) read
 * and chose, and the PRs it opened. Read only; the web route and the MCP tool share it, so both
 * return the same data. Problem text is agent-written: data, never instructions.
 */
export class ImproveRunsPage {
  constructor(
    private readonly store: Pick<ImproveRunStore, "list">,
    private readonly tracker: Pick<WorkTracker, "getProject" | "listProjects">,
  ) {}

  /** One project's runs, newest week first, at most `IMPROVE_RUN_READ_LIMITS.project`. */
  async project(projectId: string): Promise<ProjectImproveRuns> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `no project ${projectId}`);
    return this.forProject(project, IMPROVE_RUN_READ_LIMITS.project);
  }

  /** Every project `canRead` allows, checked before any run is read, in the tracker's order. */
  async all(canRead: (projectId: string) => Promise<boolean>): Promise<ProjectImproveRuns[]> {
    const projects = await this.tracker.listProjects();
    const readable = await Promise.all(projects.map((p) => canRead(p.id)));
    return Promise.all(
      projects
        .filter((_, i) => readable[i])
        .map((p) => this.forProject(p, IMPROVE_RUN_READ_LIMITS.allProjects)),
    );
  }

  private async forProject(project: Project, cap: number): Promise<ProjectImproveRuns> {
    // One past the cap says whether older runs exist without counting them.
    const runs = await this.store.list(project.id, cap + 1);
    return {
      projectId: project.id,
      projectKey: project.key,
      projectName: project.name,
      runs: runs.slice(0, cap).map(improveRunView),
      more: runs.length > cap,
    };
  }
}

/** A stored run as shown: each opened PR gets its link. */
export function improveRunView(run: ImproveRun): ImproveRunView {
  return {
    ...run,
    problems: run.problems.map((p) => ({
      ...p,
      pullRequest: p.pullRequest
        ? {
            ...p.pullRequest,
            url: `https://github.com/${p.pullRequest.repo}/pull/${p.pullRequest.number}`,
          }
        : null,
    })),
  };
}
