import {
  DEFAULT_CHECK_COMMANDS,
  GO_CHECK_COMMANDS,
  type CodeHost,
  type DetectedChecks,
  type Project,
} from "@andy/contracts";

/**
 * Detecting a project's checks from its repo (AI-685, ADR-0446). A project with no check commands
 * of its own runs what its default branch's root files call for, read at a task start and stored
 * on the project, so the prompt, the run context, the settings page and MCP all show one list.
 */

/** How long a detection is reused before the repo is read again (ADR-0191: one read per day). */
export const DETECTED_CHECKS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A failed read is retried sooner, but still at most once an hour per project. */
export const DETECTED_CHECKS_RETRY_MS = 60 * 60 * 1000;

/**
 * The checks a repo's root file names call for: Go's when it has `go.mod`, the pnpm scripts when
 * it has `pnpm-lock.yaml` or `package.json`, Go first when it has both. Empty: neither.
 */
export function checksFromRootFiles(files: readonly string[]): string[] {
  const names = new Set(files);
  const go = names.has("go.mod");
  const node = names.has("pnpm-lock.yaml") || names.has("package.json");
  return [...(go ? GO_CHECK_COMMANDS : []), ...(node ? DEFAULT_CHECK_COMMANDS : [])];
}

/** Whether the stored detection still holds for `repo` at `now`; false when there is none. */
export function detectionFresh(
  detected: DetectedChecks | null | undefined,
  repo: string,
  now: Date,
): boolean {
  if (!detected || detected.repo !== repo) return false;
  const age = now.getTime() - new Date(detected.at).getTime();
  const maxAge = detected.readFailed ? DETECTED_CHECKS_RETRY_MS : DETECTED_CHECKS_MAX_AGE_MS;
  return age >= 0 && age < maxAge;
}

type Log = (severity: "WARNING", message: string, fields: Record<string, unknown>) => void;

/**
 * The project's detection, read fresh from the repo only when it needs one: no own checks, and
 * none stored for this repo within the cache's age. Null: nothing to store (own checks set, or
 * the stored one still holds). A read that fails is logged and stored as `readFailed` with the
 * last good commands for the repo (none: the default checks run); the next read waits an hour.
 */
export async function detectChecks(
  host: Pick<CodeHost, "getRepo" | "listFiles">,
  project: Pick<Project, "id" | "repos" | "checkCommands" | "detectedChecks">,
  now: Date,
  log: Log,
): Promise<DetectedChecks | null> {
  const repo = project.repos[0];
  if (!repo || project.checkCommands.length > 0) return null;
  if (detectionFresh(project.detectedChecks, repo, now)) return null;
  const at = now.toISOString();
  // A failed read keeps the last good detection for this repo, so a rate limit or a token error
  // can't swap a Go project's checks for the default pnpm ones; only its age and flag change.
  const stored = project.detectedChecks;
  const previous = stored?.repo === repo ? stored.commands : [];
  const failed = (reason: string): DetectedChecks => {
    log(
      "WARNING",
      previous.length > 0
        ? "agent checks not read from the repo; the last detected checks run"
        : "agent checks not detected from the repo; the default checks run",
      { projectId: project.id, repo, reason },
    );
    return { repo, commands: [...previous], readFailed: true, at };
  };
  try {
    const info = await host.getRepo(repo);
    if (!info) return failed("the repo isn't found or the app isn't installed on it");
    const files = await host.listFiles(repo, "", info.defaultBranch);
    if (!files) return failed("the repo's root folder couldn't be listed");
    return { repo, commands: checksFromRootFiles(files), readFailed: false, at };
  } catch (err) {
    return failed(String(err));
  }
}
