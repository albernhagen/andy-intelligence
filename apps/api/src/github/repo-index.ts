import type { Project, WorkTracker } from "@andy/contracts";
import { projectForRepo } from "@andy/domain";

/** How long the repo → project map is reused; a new registration applies within this time. */
export const REPO_INDEX_TTL_MS = 60_000;

/** Caches the project list briefly so a burst of deliveries costs one Firestore list. */
export class RepoIndex {
  private projects: Project[] = [];
  private loadedAt = -Infinity;

  constructor(
    private readonly tracker: WorkTracker,
    private readonly now: () => number = Date.now,
  ) {}

  async projectFor(repo: string): Promise<Project | null> {
    if (this.now() - this.loadedAt >= REPO_INDEX_TTL_MS) {
      this.projects = await this.tracker.listProjects();
      this.loadedAt = this.now();
    }
    return projectForRepo(this.projects, repo);
  }
}
