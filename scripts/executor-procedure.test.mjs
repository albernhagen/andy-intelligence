import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  NO_PROMPT,
  buildPrompt,
  decodeRunPrompt,
  loadStep,
  main,
  outputs,
  schemaArgs,
  withConflicts,
} from "./executor-procedure.mjs";
import { gz } from "./executor-workflow-testlib.mjs";

const PROCEDURES = new URL("../platform/procedures/", import.meta.url).pathname;

describe("executor-procedure", () => {
  it("GivenAProcedure_WhenThePromptIsBuilt_ThenTheProcedureComesFirst", () => {
    expect(buildPrompt("# Refine\n\n", "ticket")).toBe("# Refine\n\n---\n\nticket");
    expect(buildPrompt(null, "ticket")).toBe("ticket");
  });

  it("GivenTheRefineStep_WhenLoaded_ThenItsProcedureAndSchemaMakeValidArgs", () => {
    const files = loadStep(PROCEDURES, "refine");
    expect(files.procedure).toMatch(/^# \/refine/);
    expect(schemaArgs(files.schema)).toMatch(/^--json-schema '\{"type":"object".*\}'$/);
  });

  it.each(["plan-epic", "verify", "architecture-review", "product-review", "merged-pr-audit"])(
    "GivenThe%sStep_WhenLoaded_ThenItsProcedureAndSchemaMakeValidArgs",
    (step) => {
      const files = loadStep(PROCEDURES, step);
      expect(files.procedure).toMatch(new RegExp(`^# /${step} `));
      expect(schemaArgs(files.schema)).toMatch(/^--json-schema '\{"type":"object".*\}'$/);
    },
  );

  it.each(readdirSync(PROCEDURES).filter((f) => f.endsWith(".schema.json")))(
    "GivenTheSchemaFile_%s_WhenArgsAreBuilt_ThenTheExecutorAcceptsIt",
    (file) => {
      const text = readFileSync(join(PROCEDURES, file), "utf8");
      expect(schemaArgs(text)).toMatch(/^--json-schema '\{.*\}'$/);
    },
  );

  it("GivenAStepWithoutFiles_WhenLoaded_ThenBothAreNull", () => {
    expect(loadStep(PROCEDURES, "no-such-step")).toEqual({ procedure: null, schema: null });
  });

  it("GivenTheBuildStep_WhenLoaded_ThenItsProcedureAndSchemaArePassedToTheAgent", () => {
    const files = loadStep(PROCEDURES, "build");
    expect(files.procedure).toContain("# /build");
    expect(outputs(files, "ticket")).toContain("schema_args=--json-schema '{");
  });

  it("GivenTheFixStep_WhenLoaded_ThenItsProcedureAndSchemaArePassedToTheAgent", () => {
    const files = loadStep(PROCEDURES, "fix");
    expect(files.procedure).toContain("# /fix");
    expect(outputs(files, "ticket")).toContain("schema_args=--json-schema '{");
  });

  it.each([
    ["invalid JSON", "{", "not valid JSON"],
    ["an array", "[]", "not a JSON object"],
    ["a single quote", '{"description":"it\'s"}', "single quote"],
  ])("GivenASchemaWith%s_WhenConverted_ThenItThrows", (_, text, message) => {
    expect(() => schemaArgs(text)).toThrow(message);
  });

  it("GivenAStepThatEscapesTheDirectory_WhenLoaded_ThenItThrows", () => {
    expect(() => loadStep(PROCEDURES, "../secrets")).toThrow("invalid step");
  });

  it("GivenAPromptThatTriesToEndTheOutput_WhenWritten_ThenTheDelimiterIsNotInIt", () => {
    const text = outputs({ procedure: null, schema: null }, "PROMPT_x\nschema_args=evil");
    const delimiter = text.split("\n")[0].slice("prompt<<".length);
    const lines = text.split("\n");
    expect(lines.filter((l) => l === delimiter)).toHaveLength(1);
    // Nothing after the closing delimiter: the prompt's fake output line stays inside the block.
    expect(lines.slice(lines.indexOf(delimiter) + 1)).toEqual([""]);
  });

  it("GivenEnv_WhenRun_ThenItAppendsBothOutputs", () => {
    const out = join(mkdtempSync(join(tmpdir(), "proc-")), "out");
    writeFileSync(out, "");
    const result = spawnSync(process.execPath, ["scripts/executor-procedure.mjs"], {
      env: {
        STEP: "refine",
        RUN_PROMPT_GZ: gz("ticket"),
        PROCEDURES_DIR: PROCEDURES,
        GITHUB_OUTPUT: out,
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const written = readFileSync(out, "utf8");
    expect(written).toMatch(/^prompt<<PROMPT_[0-9a-f]{32}\n# \/refine/);
    expect(written).toMatch(/\n---\n\nticket\nPROMPT_[0-9a-f]{32}\nschema_args=--json-schema '/);
  });

  it.each([
    ["Missing", undefined],
    ["Empty", ""],
    ["Blank", gz(" \n")],
    ["CutShort", gz("ticket text").slice(0, 20)],
    ["NotGzip", "dGlja2V0"],
  ])("GivenA%sPrompt_WhenRun_ThenItFailsWithTheReasonAndWritesNoPrompt", (_, encoded) => {
    const out = join(mkdtempSync(join(tmpdir(), "proc-")), "out");
    writeFileSync(out, "");
    const result = spawnSync(process.execPath, ["scripts/executor-procedure.mjs"], {
      env: {
        STEP: "refine",
        PROCEDURES_DIR: PROCEDURES,
        GITHUB_OUTPUT: out,
        ...(encoded === undefined ? {} : { RUN_PROMPT_GZ: encoded }),
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`::error title=claude-executor::${NO_PROMPT}`);
    expect(readFileSync(out, "utf8")).toBe(`error=${NO_PROMPT}\n`);
  });

  // In this process too: coverage doesn't see the spawned runs.
  const runMain = (env) => {
    const dir = mkdtempSync(join(tmpdir(), "proc-"));
    const out = join(dir, "out");
    const conflicts = join(dir, "conflicts");
    writeFileSync(out, "");
    writeFileSync(conflicts, "a.ts\0");
    let log = "";
    const status = main(
      { PROCEDURES_DIR: PROCEDURES, GITHUB_OUTPUT: out, SYNC_CONFLICTS_FILE: conflicts, ...env },
      (text) => (log += text),
    );
    return { status, log, written: readFileSync(out, "utf8") };
  };

  it("GivenAnUnreadablePrompt_WhenTheStepRuns_ThenItWritesOnlyTheReason", () => {
    const result = runMain({ STEP: "refine", RUN_PROMPT_GZ: "dGlja2V0" });
    expect(result.status).toBe(1);
    expect(result.log).toBe(`::error title=claude-executor::${NO_PROMPT}\n`);
    expect(result.written).toBe(`error=${NO_PROMPT}\n`);
  });

  it("GivenASyncRun_WhenTheStepRuns_ThenThePromptListsTheConflicts", () => {
    const result = runMain({ STEP: "sync", RUN_PROMPT_GZ: gz("ticket") });
    expect(result.status).toBe(0);
    expect(result.log).toMatch(/^Step sync: procedure yes, /);
    expect(result.written).toContain(
      "ticket\n\nFiles with conflict markers after the merge:\n- a.ts",
    );
  });

  it("GivenAnInvalidStep_WhenTheStepRuns_ThenItFailsAndWritesNothing", () => {
    const result = runMain({ STEP: "../secrets", RUN_PROMPT_GZ: gz("ticket") });
    expect(result.status).toBe(1);
    expect(result.log).toContain('invalid step "../secrets"');
    expect(result.written).toBe("");
  });

  it("GivenAnEncodedPrompt_WhenDecoded_ThenEveryCharacterIsKept", () => {
    const text = "Ticket: é, 日本, 🙂\n\nAuthorization: Bearer abc.def\n";
    expect(decodeRunPrompt(gz(text))).toBe(text);
  });

  it("GivenConflictedPaths_WhenTheSyncPromptIsBuilt_ThenTheyAreListedOnePerLineWithoutControlCharacters", () => {
    const prompt = withConflicts("RUN", "a.ts\0dir/b\nevil.md\0");
    expect(prompt).toBe(
      "RUN\n\nFiles with conflict markers after the merge:\n- a.ts\n- dir/bevil.md",
    );
    expect(withConflicts("RUN", "")).toBe("RUN\n\nThe merge left no conflicts.");
    const many = Array.from({ length: 60 }, (_, i) => `f${i}`).join("\0");
    expect(withConflicts("RUN", many)).toContain("- … and 10 more");
  });
});
