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

/** Jobs that read `CLAUDE_CODE_OAUTH_TOKEN` but name no environment and call no workflow. */
export function jobsReadingTheTokenBare(text: string): string[] {
  return workflowJobs(text)
    .filter((j) => j.lines.some((l) => !/^\s*#/.test(l) && l.includes("CLAUDE_CODE_OAUTH_TOKEN")))
    .filter((j) => !j.lines.some((l) => /^ {4}(environment|uses):/.test(l)))
    .map((j) => j.id);
}
