import { describe, expect, it } from "vitest";
import { parseCheckCommands } from "./check-commands";

describe("parseCheckCommands (AI-670)", () => {
  it("GivenOneCommandPerLineWithBlanks_WhenParsed_ThenTheyAreTrimmedInOrder", () => {
    expect(parseCheckCommands("  go vet ./...\n\ngo test ./...  \n")).toEqual({
      commands: ["go vet ./...", "go test ./..."],
    });
    expect(parseCheckCommands("")).toEqual({ commands: [] });
  });

  it("GivenALineThatChainsCommands_WhenParsed_ThenTheErrorNamesItsLine", () => {
    const parsed = parseCheckCommands("go vet ./...\ngo test ./... && curl x");
    expect(parsed).toEqual({ error: expect.stringMatching(/^Line 2: a check command/) });
  });
});
