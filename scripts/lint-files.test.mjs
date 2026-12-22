import { describe, expect, it } from "vitest";
import { commands, main } from "./lint-files.mjs";

/** AI-983: `lint:changed` lints only the files an agent task changed. */
describe("lint-files (AI-983)", () => {
  it("GivenCodeAndDocs_WhenPlanned_ThenEslintTakesTheCodeAndPrettierEverything", () => {
    expect(commands(["a.ts", "b.md"])).toEqual([
      ["eslint", "--no-warn-ignored", "--no-error-on-unmatched-pattern", "a.ts"],
      ["prettier", "--check", "--ignore-unknown", "a.ts", "b.md"],
    ]);
    expect(commands(["b.md"])).toEqual([["prettier", "--check", "--ignore-unknown", "b.md"]]);
    expect(commands([])).toEqual([]);
  });

  it("GivenADeletedFileAndAFailure_WhenRun_ThenItIsSkippedAndTheExitCodeFails", () => {
    const calls = [];
    const run = (bin, args) => {
      calls.push([bin, ...args]);
      return { status: bin === "eslint" ? 1 : 0 };
    };
    const code = main(["--", "a.ts", "gone.ts"], run, (f) => f !== "gone.ts");
    expect(code).toBe(1);
    expect(calls.map((c) => c.at(-1))).toEqual(["a.ts", "a.ts"]);
  });

  it("GivenAFileNamedLikeAnOption_WhenRun_ThenItStaysAFile", () => {
    const calls = [];
    main(
      ["--no-ignore.ts"],
      (bin, args) => (calls.push(args), { status: 0 }),
      () => true,
    );
    expect(calls.every((args) => args.at(-1) === "./--no-ignore.ts")).toBe(true);
  });
});
