import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// AI-1433 (ADR-0715): what keeps a PR out of the review run started from main, as its file's shape.

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const text = readFileSync(join(root, ".github/workflows/review-dispatch.yml"), "utf8");
const code = text
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");
/** A job's own lines. */
const job = (name) =>
  code.split(/^ {2}(?=[\w-]+:$)/m).find((part) => part.startsWith(`${name}:`)) ?? "";

describe("review-dispatch.yml", () => {
  it("GivenTheTrigger_WhenRead_ThenOnlyADispatchWithThePrAndTheRecord", () => {
    const on = code.slice(code.indexOf("\non:"), code.indexOf("\npermissions:"));
    expect([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])).toEqual(["workflow_dispatch"]);
    expect([...on.matchAll(/^ {6}(\w+):/gm)].map((m) => m[1])).toEqual([
      "pr_number",
      "dispatch_id",
    ]);
  });

  it("GivenTheSteps_WhenRead_ThenNothingAPrCanWriteIsUsed", () => {
    expect(code).not.toMatch(/actions\/cache|setup-node|setup-pnpm|cache:|-artifact@/);
    // Never a checkout of anything but main's own commit, and no local action a PR could change.
    expect(code).not.toMatch(/^\s+(ref|repository):/m);
    expect(code).not.toMatch(/uses:\s*\.\//);
    expect(code.match(/actions\/checkout@/g)).toHaveLength(3);
    expect(code.match(/persist-credentials: false/g)).toHaveLength(3);
    for (const [, ref] of code.matchAll(/uses:\s*\S+@(\S+)/g))
      expect(ref).toMatch(/^[0-9a-f]{40}$/);
  });

  it("GivenInputs_WhenUsed_ThenOnlyThroughEnvAndNeverAsTheGroupsPrNumber", () => {
    expect(code).toContain("group: review-dispatch-${{ inputs.dispatch_id }}");
    const uses = code.split("\n").filter((l) => l.includes("inputs."));
    expect(uses.filter((l) => !/^\s+(PR_NUMBER|DISPATCH_ID|group): /.test(l))).toEqual([]);
    for (const line of code.split("\n")) if (/\brun:/.test(line)) expect(line).not.toContain("${{");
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
      const required = readFileSync(join(root, `.github/workflows/${role}-review.yml`), "utf8");
      expect(limit(required)).toBeDefined();
      expect(limit(code)).toBe(limit(required));
    }
  });
});
