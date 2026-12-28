// AI-1274 (ADR-0611): the review check's copy of packages/domain/src/claude-token-jobs.ts, which
// the API uses before it deletes a repo's Claude token. Plain Node, no install: the review job
// runs it before any dependency is there. scripts/claude-token-environments.test.mjs keeps the
// two equal. Usage: node bare-jobs.mjs <workflow file>... prints `file: job` per bare reader.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const UNREAD_JOBS = "(not read: unexpected layout)";

const readsToken = (l) =>
  !/^\s*#/.test(l) && (l.includes("CLAUDE_CODE_OAUTH_TOKEN") || /secrets:\s*inherit/.test(l));

/** AI-1322 (ADR-0611): a local workflow, or this repo's own workflow at main, exactly. */
const callsCoveredWorkflow = (l) =>
  /^ {4}uses:\s*(\.\/|albernhagen\/andy-intelligence\/\.github\/workflows\/[\w.-]+\.ya?ml@main\s*(#.*)?$)/.test(
    l,
  );

/** Each job's id and lines, from a workflow's `jobs:` block. */
export function workflowJobs(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === "jobs:");
  if (start < 0) return [];
  const jobs = [];
  for (const line of lines.slice(start + 1)) {
    const key = /^ {2}([\w-]+):\s*$/.exec(line);
    if (key?.[1]) jobs.push({ id: key[1], lines: [] });
    // A job key this reader doesn't know (quoted, flow style): its lines are read as unread.
    else if (/^ {2}\S/.test(line) && !/^ {2}#/.test(line))
      jobs.push({ id: UNREAD_JOBS, lines: [line] });
    else if (/^\S/.test(line)) break;
    else jobs.at(-1)?.lines.push(line);
  }
  return jobs;
}

/** Jobs that read the token but name no environment and call no workflow; see the domain copy. */
export function jobsReadingTheTokenBare(text) {
  const jobs = workflowJobs(text);
  const bare = jobs
    .filter((j) => j.lines.some(readsToken))
    .filter((j) => !j.lines.some((l) => /^ {4}environment:/.test(l)))
    // A job calling a workflow in this repo, or a platform workflow at main (AI-1322: managed
    // repos' callers), is covered by that workflow's jobs; one in another repo or at another ref
    // isn't read, so passing it the token keeps the secret.
    .filter((j) => !j.lines.some(callsCoveredWorkflow))
    .map((j) => j.id);
  const inJobs = jobs.reduce((n, j) => n + j.lines.filter(readsToken).length, 0);
  // Every mention counts but those under `on:` (`workflow_call.secrets` names the token).
  let top = "";
  const all = text.split("\n").filter((l) => {
    top = /^([\w-]+):/.exec(l)?.[1] ?? top;
    return top !== "on" && readsToken(l);
  }).length;
  return [...new Set(all > inJobs ? [...bare, UNREAD_JOBS] : bare)];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  for (const file of process.argv.slice(2)) {
    for (const job of jobsReadingTheTokenBare(readFileSync(file, "utf8"))) {
      console.log(`${file}: ${job}`);
    }
  }
}
