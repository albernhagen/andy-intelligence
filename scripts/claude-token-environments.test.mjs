// AI-1268 (ADR-0608): every job that reads the Claude token names an environment, so the token can
// leave the repo secrets (AI-1274) without breaking a workflow. A job that calls a reusable
// workflow (`uses:`) is covered by that workflow's own jobs.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "../.github/workflows");

/** Each job's id and lines, from a workflow's `jobs:` block (two-space job keys). */
function jobsOf(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === "jobs:");
  if (start < 0) return [];
  const jobs = [];
  for (const line of lines.slice(start + 1)) {
    const key = /^ {2}([\w-]+):\s*$/.exec(line);
    if (key) jobs.push({ id: key[1], lines: [] });
    else if (/^\S/.test(line)) break;
    else jobs.at(-1)?.lines.push(line);
  }
  return jobs;
}

/** Jobs that read the token but name no environment and call no reusable workflow. */
function unguardedJobs(text) {
  return jobsOf(text)
    .filter((j) => j.lines.some((l) => !/^\s*#/.test(l) && l.includes("CLAUDE_CODE_OAUTH_TOKEN")))
    .filter((j) => !j.lines.some((l) => /^ {4}(environment|uses):/.test(l)))
    .map((j) => j.id);
}

describe("Claude token environments", () => {
  it("GivenAJobReadingTheTokenWithNoEnvironment_WhenChecked_ThenItIsNamed", () => {
    const text = [
      "jobs:",
      "  a:",
      "    environment: review",
      "    steps:",
      "      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      "  b:",
      "    steps:",
      "      # CLAUDE_CODE_OAUTH_TOKEN in a comment only",
      "  c:",
      "    steps:",
      "      - run: echo ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
      "  d:",
      "    uses: ./.github/workflows/x.yml",
      "    secrets:",
      "      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    ].join("\n");
    expect(unguardedJobs(text)).toEqual(["c"]);
  });

  it("GivenTheRepoWorkflows_WhenChecked_ThenEveryJobReadingTheTokenNamesAnEnvironment", () => {
    const bad = readdirSync(DIR)
      .filter((f) => f.endsWith(".yml"))
      .flatMap((f) => unguardedJobs(readFileSync(join(DIR, f), "utf8")).map((j) => `${f}: ${j}`));
    expect(bad).toEqual([]);
  });
});
