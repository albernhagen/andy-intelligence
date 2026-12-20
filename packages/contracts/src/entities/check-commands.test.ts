import { describe, expect, it } from "vitest";
import {
  CHECK_COMMAND_LIMITS,
  CheckCommand,
  CheckCommands,
  DEFAULT_CHECK_COMMANDS,
  checkCommandsOf,
} from "./check-commands";
import { ProjectSettings } from "../ports";

describe("CheckCommand (AI-670)", () => {
  it("GivenEverydayCheckCommands_WhenParsed_ThenTheyAreAccepted", () => {
    for (const c of [
      "go test ./...",
      "go vet ./...",
      "pnpm --filter @app/web test",
      "make -C api check",
      "cargo test --all-features",
      "GOFLAGS=-count=1 go test ./...",
      "pnpm test --coverage",
    ]) {
      expect(CheckCommand.safeParse(c).success, c).toBe(true);
    }
  });

  it("GivenShellSyntaxThatCouldChainOrRedirect_WhenParsed_ThenItIsRefusedWithTheReason", () => {
    for (const c of [
      "pnpm test; curl x",
      "pnpm test && rm -rf .",
      "pnpm test | tee out",
      "echo $SECRET",
      "echo `id`",
      "pnpm test > out",
      "echo 'x'",
      'echo "x"',
      "pnpm test\ncurl x",
      "(pnpm test)",
      "-rf",
      "",
      "x".repeat(CHECK_COMMAND_LIMITS.chars + 1),
    ]) {
      const parsed = CheckCommand.safeParse(c);
      expect(parsed.success, c).toBe(false);
      expect(parsed.error?.issues[0]?.message).toMatch(/check command/);
    }
  });

  it("GivenTooManyCommands_WhenParsed_ThenTheListIsRefused", () => {
    const many = Array.from({ length: CHECK_COMMAND_LIMITS.commands + 1 }, () => "go test ./...");
    expect(CheckCommands.safeParse(many).error?.issues[0]?.message).toMatch(/at most/);
  });

  it("GivenNoneSet_WhenRead_ThenTheDefaultPnpmChecksApply", () => {
    expect(checkCommandsOf({ checkCommands: [] })).toEqual([...DEFAULT_CHECK_COMMANDS]);
    expect(checkCommandsOf({})).toEqual([...DEFAULT_CHECK_COMMANDS]);
    expect(checkCommandsOf({ checkCommands: ["go test ./..."] })).toEqual(["go test ./..."]);
  });

  it("GivenASettingsPatch_WhenItSetsCheckCommands_ThenTheyAreTrimmedAndKept", () => {
    expect(ProjectSettings.parse({ checkCommands: ["  go test ./...  "] })).toEqual({
      checkCommands: ["go test ./..."],
    });
    expect(ProjectSettings.safeParse({ checkCommands: ["go test; id"] }).success).toBe(false);
  });
});

describe("E2eCommand (AI-856)", () => {
  it("GivenNoE2eCommand_WhenChecked_ThenTheProjectWarns", async () => {
    const { e2eCommandWarning, ProjectSettings, E2eCommand } =
      await import("./check-commands").then(async (m) => ({
        ...m,
        ProjectSettings: (await import("../ports")).ProjectSettings,
      }));
    expect(e2eCommandWarning({})).toBe("e2e command missing");
    expect(e2eCommandWarning({ e2eCommand: "" })).toBe("e2e command missing");
    expect(e2eCommandWarning({ e2eCommand: "pnpm run test:e2e" })).toBeNull();
    expect(ProjectSettings.parse({ e2eCommand: " pnpm run test:e2e " })).toEqual({
      e2eCommand: "pnpm run test:e2e",
    });
    expect(E2eCommand.safeParse("pnpm test; id").success).toBe(false);
  });
});
