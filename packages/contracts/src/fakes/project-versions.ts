import type { ProjectVersions } from "../ports/project-versions";

/** @public Used by @andy/api, @andy/domain through `exports.gen.ts`, which knip doesn't follow. */
export class InMemoryProjectVersions implements ProjectVersions {
  private readonly versions = new Map<string, number>();

  async get(projectId: string): Promise<number> {
    return this.versions.get(projectId) ?? 0;
  }

  async bump(projectId: string): Promise<void> {
    this.versions.set(projectId, (this.versions.get(projectId) ?? 0) + 1);
  }
}
