import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// AI-1433 (ADR-0715), AI-1521 (ADR-0773): what keeps a PR out of the review run started from main,
// as its files' shape: the two callers and the platform's shared workflow they call.

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const codeOf = (path) =>
  readFileSync(join(root, path), "utf8")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
const code = codeOf(".github/workflows/review-dispatch-run.yml");
/** A job's own lines. */
const job = (name) =>
  code.split(/^ {2}(?=[\w-]+:$)/m).find((part) => part.startsWith(`${name}:`)) ?? "";
const JOBS = ["record", "review", "report"];

describe.each([
  ".github/workflows/review-dispatch.yml",
  "template/.github/workflows/review-dispatch.yml",
])("%s", (path) => {
  const caller = codeOf(path);

  it("GivenTheTrigger_WhenRead_ThenOnlyADispatchWithThePrAndTheRecord", () => {
    const on = caller.slice(caller.indexOf("\non:"), caller.indexOf("\npermissions:"));
    expect([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])).toEqual(["workflow_dispatch"]);
    expect([...on.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1])).toEqual([
      "pr_number",
      "dispatch_id",
    ]);
  });

  it("GivenTheJob_WhenRead_ThenItOnlyCallsTheSharedWorkflowWithTheInputsAndTheModelToken", () => {
    expect(caller).toContain("\npermissions: {}\n");
    expect(caller).toContain("group: review-dispatch-${{ inputs.dispatch_id }}");
    const jobs = caller.slice(caller.indexOf("\njobs:"));
    expect(jobs).not.toMatch(/\bsteps:|\brun:|environment:|inherit/);
    expect(jobs.match(/[\w-]+: (?:read|write)\b/g)).toEqual([
      "contents: read",
      "pull-requests: read",
      "id-token: write",
    ]);
    expect(jobs.match(/\$\{\{.*?\}\}/g)).toEqual([
      "${{ inputs.pr_number }}",
      "${{ inputs.dispatch_id }}",
      "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    ]);
  });
});

describe("review-dispatch-run.yml", () => {
  it("GivenTheSteps_WhenRead_ThenNothingAPrCanWriteIsUsed", () => {
    expect(code).not.toMatch(/actions\/cache|setup-node|setup-pnpm|cache:|-artifact@/);
    expect(code).not.toMatch(/uses:\s*\.\//);
    const checkouts = code.match(/actions\/checkout@/g);
    expect(code.match(/persist-credentials: false/g)).toHaveLength(checkouts.length);
    for (const [, ref] of code.matchAll(/uses:\s*\S+@(\S+)/g))
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
  });

  it("GivenTheCheckouts_WhenRead_ThenOnlyTheReposMainAndThePlatformAtTheRunsOwnCommit", () => {
    // No other ref: a checkout without one is the commit the run was started on, main's.
    const value = (key) =>
      [...code.matchAll(new RegExp(`^ +${key}: (.+)$`, "gm"))].map((m) => m[1]);
    expect(value("repository")).toEqual(JOBS.map(() => "albernhagen/andy-intelligence"));
    expect(value("ref")).toEqual([
      "${{ steps.sha.outputs.platform-sha }}",
      "${{ needs.record.outputs.platform-sha }}",
      "${{ needs.record.outputs.platform-sha }}",
    ]);
    expect(job("record")).toContain(".job_workflow_sha");
    for (const name of ["record", "review"]) {
      expect(job(name).match(/actions\/checkout@/g)).toHaveLength(2);
      expect(job(name)).toContain('mv .review-platform "$RUNNER_TEMP/platform"');
      // Every script is the platform's, never the working tree's.
      expect(job(name)).not.toMatch(/node (?!"\$PLATFORM\/scripts\/)/);
    }
    // The last job has no other repo's files to run.
    expect(job("report").match(/actions\/checkout@/g)).toHaveLength(1);
  });

  it("GivenTheAgentStep_WhenReached_ThenTheReposOwnClaudeConfigIsGone", () => {
    const steps = job("review");
    const removed = steps.indexOf("run: rm -rf .claude .mcp.json");
    expect(removed).toBeGreaterThan(-1);
    expect(removed).toBeLessThan(steps.indexOf("anthropics/claude-code-action@"));
  });

  it("GivenInputs_WhenUsed_ThenOnlyThroughEnv", () => {
    const uses = code.split("\n").filter((l) => l.includes("inputs."));
    expect(uses.filter((l) => !/^\s+(PR_NUMBER|DISPATCH_ID): /.test(l))).toEqual([]);
    const scripts = [...code.matchAll(/^( +)run: (?:\|\n((?:\1 {2}.*\n|\n)+)|(.*))/gm)];
    expect(scripts.length).toBeGreaterThan(8);
    for (const [, , block, line] of scripts) expect(block ?? line).not.toContain("${{");
  });

  it("GivenTheJobs_WhenRead_ThenTheAgentCantReachTheControlPlaneAndNoJobCanWrite", () => {
    expect(code).toContain("\npermissions: {}\n");
    expect(code.match(/[\w-]+: write/g)).toEqual(["id-token: write", "id-token: write"]);
    expect(job("review")).toContain("environment: review");
    expect(job("review")).not.toContain("id-token");
    for (const name of ["record", "report"]) {
      expect(job(name)).toContain("id-token: write");
      expect(job(name)).not.toMatch(/environment:|secrets\./);
    }
    expect(code.match(/secrets\.\w+/g)).toEqual(["secrets.CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(code).toContain('--allowedTools "Read,Glob,Grep"');
  });

  it("GivenTheRequiredReviews_WhenCompared_ThenTheTurnLimitIsTheSame", () => {
    // Otherwise the trial would compare the limits, not the reviews (AI-1446).
    const limit = (t) => /--max-turns (\d+)/.exec(t)?.[1];
    for (const role of ["security", "adversarial"]) {
      const required = codeOf(`.github/workflows/${role}-review.yml`);
      expect(limit(required)).toBeDefined();
      expect(limit(code)).toBe(limit(required));
    }
  });
});
