/**
 * AI-1274 (ADR-0608): which workflow jobs read the Claude token without naming an environment.
 * The repo secret may go only once a repo has none: those jobs would lose the token. A line
 * reader, not a YAML parser: job keys sit two spaces in under `jobs:`, their own keys four. A job
 * that calls a reusable workflow (`uses:`) is covered by that workflow's jobs.
 */

/** Each job's id and lines, from a workflow's `jobs:` block. */
export function workflowJobs(text: string): { id: string; lines: string[] }[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === "jobs:");
  if (start < 0) return [];
  const jobs: { id: string; lines: string[] }[] = [];
  for (const line of lines.slice(start + 1)) {
    const key = /^ {2}([\w-]+):\s*$/.exec(line);
    if (key?.[1]) jobs.push({ id: key[1], lines: [] });
    else if (/^\S/.test(line)) break;
    else jobs.at(-1)?.lines.push(line);
  }
  return jobs;
}

/** Named when the token shows outside every job this reader found: the file is not read. */
export const UNREAD_JOBS = "(not read: unexpected layout)";

const readsToken = (l: string) => !/^\s*#/.test(l) && l.includes("CLAUDE_CODE_OAUTH_TOKEN");

/**
 * Jobs that read `CLAUDE_CODE_OAUTH_TOKEN` but name no environment and call no workflow. A file
 * that mentions the token outside every job found (other indentation, tabs, a flow mapping) adds
 * `UNREAD_JOBS`, so a layout this reader doesn't know keeps the repo secret. Mirrored by
 * `platform/actions/review-owner-check/bare-jobs.mjs` (the review check); a test keeps them equal.
 */
export function jobsReadingTheTokenBare(text: string): string[] {
  const jobs = workflowJobs(text);
  const bare = jobs
    .filter((j) => j.lines.some(readsToken))
    .filter((j) => !j.lines.some((l) => /^ {4}(environment|uses):/.test(l)))
    .map((j) => j.id);
  const inJobs = jobs.reduce((n, j) => n + j.lines.filter(readsToken).length, 0);
  // Every mention counts but those under `on:` (`workflow_call.secrets` names the token).
  let top = "";
  const all = text.split("\n").filter((l) => {
    top = /^([\w-]+):/.exec(l)?.[1] ?? top;
    return top !== "on" && readsToken(l);
  }).length;
  return all > inJobs ? [...bare, UNREAD_JOBS] : bare;
}
