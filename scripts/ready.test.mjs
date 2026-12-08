import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { STEP_IDS, bodyProblems, parseArgs, plan, run, summary } from "./ready.mjs";

const LINK = "Ticket: https://ai.andybernhagen.com/p/ai/t/AI-440";
const NOTE =
  "What changed: A command.\nHow it works: A script.\n\n## Summary\n\nx\n\n## Risks\n\nNone.\n\n## How verified\n\nTests.";

describe("bodyProblems", () => {
  it("GivenALinkAndANote_WhenChecked_ThenNoProblems", () => {
    expect(bodyProblems(`${LINK}\n\n${NOTE}`)).toEqual([]);
  });

  it("GivenNoTicketLink_WhenChecked_ThenNamesIt", () => {
    expect(bodyProblems(NOTE)).toEqual([
      "No ticket link (https://ai.andybernhagen.com/p/<project>/t/<KEY>).",
    ]);
  });

  it("GivenNoSections_WhenChecked_ThenNamesEach", () => {
    const problems = bodyProblems(`${LINK}\n\nWhat changed: a.\nHow it works: b.`).join("\n");
    expect(problems).toContain('"## Summary" is missing');
    expect(problems).toContain('"## How verified" is missing');
  });

  it("GivenNoNote_WhenChecked_ThenNamesEachField", () => {
    const problems = bodyProblems(LINK).join("\n");
    expect(problems).toContain('"What changed:" is missing or empty.');
    expect(problems).toContain('"How it works:" is missing or empty.');
  });
});

describe("parseArgs", () => {
  it("GivenNoArguments_WhenParsed_ThenEverythingIsUnset", () => {
    expect(parseArgs([])).toEqual({ body: null, only: null, base: null });
  });

  it("GivenEveryOption_WhenParsed_ThenEachIsRead", () => {
    expect(parseArgs(["--body", "pr.md", "--only", "lint,test", "--base", "origin/x"])).toEqual({
      body: "pr.md",
      only: ["lint", "test"],
      base: "origin/x",
    });
  });

  it.each([
    [["--fast"], "Unknown argument --fast"],
    [["--body"], "--body needs a value"],
    [["--body", "--only"], "--body needs a value"],
    [["--only", "lint,nope"], "--only takes"],
    [["--only", ","], "--only takes"],
  ])("GivenBadArguments%j_WhenParsed_ThenThrows", (args, message) => {
    expect(() => parseArgs(args)).toThrow(message);
  });
});

describe("plan", () => {
  it("GivenNoOptions_WhenPlanned_ThenEveryStepInCiOrderAndTheNoteSkipped", () => {
    const steps = plan({ body: null, only: null, base: null });
    expect(steps.map((s) => s.id)).toEqual(STEP_IDS);
    expect(steps.at(-1).skip).toBe("no --body <file>");
    expect(steps.find((s) => s.id === "test").cmd).toEqual(["pnpm", "test", "--coverage"]);
    expect(steps.find((s) => s.id === "context").cmd.slice(1)).toEqual([
      "scripts/context-budget.mjs",
    ]);
  });

  it("GivenABase_WhenPlanned_ThenTheContextBudgetComparesAgainstIt", () => {
    const context = plan({ body: null, only: null, base: "origin/main" })[2];
    expect(context.cmd.slice(2)).toEqual(["--base", "origin/main"]);
  });

  it("GivenOnly_WhenPlanned_ThenJustThoseStepsInCiOrder", () => {
    const steps = plan({ body: null, only: ["test", "lint"], base: null });
    expect(steps.map((s) => s.id)).toEqual(["lint", "test"]);
  });

  it("GivenABodyFile_WhenTheNoteStepRuns_ThenItChecksTheFile", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ready-")), "pr.md");
    writeFileSync(file, `${LINK}\n\n${NOTE}`);
    const note = plan({ body: file, only: ["note"], base: null })[0];
    expect(note.check()).toEqual([]);
  });
});

describe("run", () => {
  const harness = (codes) => {
    const lines = [];
    const ran = [];
    let clock = 0;
    return {
      lines,
      ran,
      deps: {
        exec: (cmd) => {
          ran.push(cmd.join(" "));
          return codes[ran.length - 1];
        },
        log: (line) => lines.push(line),
        now: () => (clock += 500),
      },
    };
  };

  it("GivenAFailingStep_WhenRun_ThenLaterStepsStillRun", () => {
    const h = harness([1, 0]);
    const results = run(
      [
        { id: "lint", label: "Lint", cmd: ["pnpm", "lint"] },
        { id: "build", label: "Build", cmd: ["pnpm", "build"] },
      ],
      h.deps,
    );
    expect(h.ran).toEqual(["pnpm lint", "pnpm build"]);
    expect(results.map((r) => r.status)).toEqual(["failed", "ok"]);
    expect(h.lines).toContain("  - lint: exit 1");
  });

  it("GivenACommandThatNeverStarted_WhenRun_ThenItFails", () => {
    const h = harness([null]);
    const [result] = run([{ id: "lint", label: "Lint", cmd: ["pnpm", "lint"] }], h.deps);
    expect(result.status).toBe("failed");
    expect(h.lines).toContain("  - lint: exit none");
  });

  it("GivenASkippedStep_WhenRun_ThenItIsReportedAndNothingRuns", () => {
    const h = harness([]);
    const results = run([{ id: "note", label: "PR description", skip: "no file" }], h.deps);
    expect(results).toEqual([
      { id: "note", label: "PR description", status: "skipped", seconds: 0, detail: "no file" },
    ]);
    expect(h.lines).toEqual([]);
  });

  it("GivenACheckWithProblems_WhenRun_ThenItFailsListingThem", () => {
    const h = harness([]);
    const [result] = run([{ id: "note", label: "Note", check: () => ["Too long."] }], h.deps);
    expect(result.status).toBe("failed");
    expect(h.lines).toContain("  - Too long.");
  });

  it("GivenACheckThatThrows_WhenRun_ThenItFailsWithTheMessage", () => {
    const h = harness([]);
    const missing = plan({ body: "/no/such/pr.md", only: ["note"], base: null });
    expect(run(missing, h.deps)[0].status).toBe("failed");
    expect(h.lines.join("\n")).toContain("ENOENT");
  });
});

describe("summary", () => {
  const step = (id, status, extra = {}) => ({ id, label: id, status, seconds: 3, ...extra });

  it("GivenEveryStepOk_WhenSummarized_ThenReady", () => {
    expect(summary([step("lint", "ok"), step("note", "skipped", { detail: "no file" })])).toEqual([
      "✓ lint (3s)",
      "– note (skipped: no file)",
      "Ready.",
    ]);
  });

  it("GivenFailures_WhenSummarized_ThenNamesTheStepsToRerun", () => {
    const lines = summary([step("lint", "failed"), step("test", "failed"), step("build", "ok")]);
    expect(lines.at(-1)).toBe("Not ready: 2 failed. After a fix: pnpm ready --only lint,test");
  });
});

describe("cli", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "ready.mjs");
  const cli = (args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  it("GivenAGoodBody_WhenOnlyTheNoteRuns_ThenReady", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ready-")), "pr.md");
    writeFileSync(file, `${LINK}\n\n${NOTE}`);
    const out = cli(["--only", "note", "--body", file]);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("Ready.");
  });

  it("GivenABodyWithNoNote_WhenOnlyTheNoteRuns_ThenExitsOne", () => {
    const file = join(mkdtempSync(join(tmpdir(), "ready-")), "pr.md");
    writeFileSync(file, LINK);
    const out = cli(["--only", "note", "--body", file]);
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("pnpm ready --only note");
  });

  it("GivenABadArgument_WhenRun_ThenExitsTwo", () => {
    const out = cli(["--fast"]);
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("Unknown argument --fast");
  });
});
