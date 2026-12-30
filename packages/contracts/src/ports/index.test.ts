import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** AI-1397: every port lives in its own module, so builds that touch different ports don't share a file. */
describe("ports index (AI-1397)", () => {
  it("GivenThePortsIndex_WhenItsCodeIsRead_ThenItOnlyReExportsTheGeneratedBarrel", () => {
    const code = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, "").trim())
      .filter((line) => line !== "");
    expect(code).toEqual(['export * from "./exports.gen";']);
  });
});
