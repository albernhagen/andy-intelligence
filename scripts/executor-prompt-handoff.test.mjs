import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, WORKFLOW, runContext, stepScript } from "./executor-workflow-testlib.mjs";

/**
 * AI-1528: GitHub drops a job output whose text looks like a secret, so ticket text leaves the
 * context job encoded. The steps on both sides run as written, one's output handed to the next.
 */

const HEADER = "Authorization: Bearer eyJhbGciOi.example-token_123";
const PROMPT = `Ticket MEDI-830.\n\n${HEADER}\n\n"quotes" $(id) \`id\` é 🙂`;
const LOAD = "Load the step's procedure and result schema";

const context = (over = {}) =>
  runContext({
    runId: "run1",
    step: "build",
    model: "opus",
    maxTurns: 40,
    prompt: PROMPT,
    ticket: { projectId: "ai", key: "AI-3", title: `Accept ${HEADER}` },
    branch: "agent/AI-3/run1",
    sync: null,
    ...over,
  });

/** Runs a script with the platform's checkout in place; `text` is what it wrote as outputs. */
function run(script, env) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-"));
  mkdirSync(join(dir, "platform/platform"), { recursive: true });
  symlinkSync(join(ROOT, "scripts"), join(dir, "platform/scripts"));
  symlinkSync(join(ROOT, "platform/procedures"), join(dir, "platform/platform/procedures"));
  const output = join(dir, "output");
  writeFileSync(output, "");
  const res = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, RUNNER_TEMP: dir, ...env },
  });
  return { status: res.status, log: res.stdout + res.stderr, text: readFileSync(output, "utf8") };
}

describe("executor: ticket text between jobs (AI-1528)", () => {
  it("GivenAnAuthorizationHeaderInTheTicket_WhenThePromptCrossesJobs_ThenTheAgentGetsAllOfIt", () => {
    const r = context();
    expect(r.status, r.log).toBe(0);
    // Nothing in the job's outputs for GitHub's masking to match.
    expect(r.text).not.toMatch(/bearer|authorization/i);

    const loaded = run(stepScript(LOAD), { STEP: "build", RUN_PROMPT_GZ: r.value("prompt_gz") });
    expect(loaded.status, loaded.log).toBe(0);
    expect(loaded.text).toMatch(/^prompt<<PROMPT_[0-9a-f]{32}\n# \/build/);
    expect(loaded.text).toContain(`\n---\n\n${PROMPT}\nPROMPT_`);
  });

  it("GivenALongestPrompt_WhenItCrossesJobs_ThenItFitsOneEnvironmentVariable", () => {
    // Linux refuses a variable over 128 KiB; plain base64 of 100,000 characters is 133 KB.
    let n = 1;
    const line = () => `${(n = (n * 48271) % 2147483647).toString(36)} ticket text\n`;
    let prompt = "";
    while (prompt.length < 100_000) prompt += line();
    prompt = prompt.slice(0, 100_000);
    const encoded = context({ prompt }).value("prompt_gz");
    expect(encoded.length).toBeLessThan(120_000);
    const loaded = run(stepScript(LOAD), { STEP: "build", RUN_PROMPT_GZ: encoded });
    expect(loaded.status, loaded.log).toBe(0);
    expect(loaded.text).toContain(prompt);
  });

  it("GivenGitHubDroppedThePrompt_WhenTheAgentJobLoadsIt_ThenTheStepFailsWithTheReason", () => {
    const loaded = run(stepScript(LOAD), { STEP: "refine", RUN_PROMPT_GZ: "" });
    expect(loaded.status).toBe(1);
    expect(loaded.text).toMatch(/^error=.*prompt.*agent did not run/);
    expect(loaded.text).not.toContain("prompt<<");
  });

  it("GivenAnAuthorizationHeaderInTheTitle_WhenPublished_ThenTheScriptGetsTheWholeTitle", () => {
    const r = context();
    // `node` is a stub that prints the title the step gave it.
    const script = [
      `node() { printf 'title=%s\\n' "$(printenv TICKET_TITLE)"; }`,
      "mkdir .executor-platform",
      stepScript("Publish the change"),
    ].join("\n");
    const published = run(script, { TICKET_TITLE_GZ: r.value("ticket_title_gz") });
    expect(published.status, published.log).toBe(0);
    expect(published.log).toContain(`title=Accept ${HEADER}\n`);
  });

  it("GivenTheWorkflow_WhenRead_ThenTicketTextIsHandedOnOnlyEncoded", () => {
    const outputs = WORKFLOW.match(
      /needs\.context\.outputs\.(prompt|ticket_title|eval_criteria)\w*/g,
    );
    expect([...new Set(outputs)].sort()).toEqual([
      "needs.context.outputs.eval_criteria_gz",
      "needs.context.outputs.prompt_gz",
      "needs.context.outputs.ticket_title_gz",
    ]);
  });

  it("GivenTheWorkflow_WhenRead_ThenNoRunScriptHoldsAnExpression", () => {
    const lines = WORKFLOW.split("\n");
    const scripts = lines.flatMap((line, i) => {
      if (!/^\s*(- )?run:/.test(line)) return [];
      const indent = line.search(/\S/);
      const rest = lines.slice(i + 1);
      const end = rest.findIndex((l) => l.trim() !== "" && l.search(/\S/) <= indent);
      return [[line, ...rest.slice(0, end < 0 ? undefined : end)].join("\n")];
    });
    expect(scripts.length).toBeGreaterThan(20);
    for (const script of scripts) expect(script).not.toContain("${{");
  });
});
