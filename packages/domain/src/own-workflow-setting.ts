import type { CodeHost } from "@andy/contracts";
import { DomainError } from "./errors";
import type { ParseYaml } from "./gate-workflow";
import { startsOnPush } from "./onboarding-deploy";

/**
 * Checks the workflow file a project names as its own deploy (AI-1517, ADR-0763) before it is
 * saved: it must be on the repo's default branch and run on a push to it, or the platform would
 * wait for deploys that never come. At most two reads. The file's text is untrusted: only whether
 * it starts on a push is taken from it.
 */
export async function requireDeployWorkflow(
  host: Pick<CodeHost, "getRepo" | "readFile"> | null,
  parseYaml: ParseYaml | null,
  repo: string | undefined,
  file: string,
): Promise<void> {
  if (!repo)
    throw new DomainError("invalid_field", `can't check ${file}: the project has no repo yet`);
  const unavailable = (why: string) =>
    new DomainError("code_host_unavailable", `can't check ${file}, so nothing was saved: ${why}`);
  if (!host || !parseYaml) throw unavailable("GitHub isn't connected");

  let branch: string | undefined;
  let text: string | null = null;
  try {
    branch = (await host.getRepo(repo))?.defaultBranch;
    if (branch) text = await host.readFile(repo, `.github/workflows/${file}`, branch);
  } catch (err) {
    throw unavailable(String(err instanceof Error ? err.message : err).slice(0, 200));
  }
  if (!branch) throw unavailable(`the GitHub App isn't installed on ${repo}`);
  if (text === null) {
    throw new DomainError(
      "invalid_field",
      `${repo} has no .github/workflows/${file} on ${branch}, its default branch`,
    );
  }
  let onPush: boolean;
  try {
    onPush = startsOnPush(parseYaml, text, branch);
  } catch {
    throw new DomainError("invalid_field", `${file} on ${branch} can't be read as YAML`);
  }
  if (!onPush) {
    throw new DomainError(
      "invalid_field",
      `${file} doesn't run on push to ${branch}, so a merge wouldn't start it`,
    );
  }
}
