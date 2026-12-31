import type { CodeHost, Project, Repo } from "@andy/contracts";
import { DomainError } from "./errors";
import { pathParts, sectionText } from "./sections";

/** A project's repo as the docs PRs use it (AI-740). Out of `section-edits.ts` for its size. */
export class DocsRepo {
  constructor(private readonly codeHost: CodeHost | null) {}

  /**
   * Closes a docs PR with `comment`. True when it is closed or no longer
   * open; false when the close was refused (someone else pushed, or its head moved).
   */
  async close(repo: Repo, number: number, comment: string): Promise<boolean> {
    const host = this.host();
    const pr = await host.getPullRequest(repo.fullName, number);
    if (!pr || pr.state !== "open") return true;
    const closed = await host.closeProposal(repo.fullName, number, pr.headSha, comment);
    if (!closed) logDocs("WARNING", "docs PR not closed", { repo: repo.fullName, number });
    return closed;
  }

  /** The section's default-branch text at `path`, as a page read shows it (AI-1289). */
  async baseOf(repo: Repo, path: string): Promise<string | null> {
    const text = await this.host().readFile(
      repo.fullName,
      pathParts(path).file,
      repo.defaultBranch,
    );
    return sectionText(text, path);
  }

  host(): CodeHost {
    if (!this.codeHost) throw new DomainError("code_host_unavailable", "GitHub is not connected");
    return this.codeHost;
  }

  async repoOf(project: Project): Promise<Repo> {
    const repoName = project.repos[0];
    const repo = repoName ? await this.host().getRepo(repoName) : null;
    if (!repo) {
      throw new DomainError("invalid_repo", `project ${project.key} has no repo with the App`);
    }
    return repo;
  }
}

/** An error's message, cut to fit a log line. */
export function docsErrorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/** A structured log line of the section edits. */
export function logDocs(
  severity: "INFO" | "WARNING",
  message: string,
  fields: Record<string, unknown>,
) {
  console.log(JSON.stringify({ severity, message, component: "section-edits", ...fields }));
}
