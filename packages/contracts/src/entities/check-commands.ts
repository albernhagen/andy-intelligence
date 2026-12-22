import { z } from "zod";
import { Timestamp } from "./common";

/**
 * A project's check commands (AI-670, ADR-0240): what build, fix and sync agents run to check
 * their change, and what the executor runs itself before it pushes a sync or fix. Set by the
 * project owner; run only inside the build sandbox, joined with `&&`.
 */
export const CHECK_COMMAND_LIMITS = { commands: 8, chars: 200 } as const;

/**
 * Letters, digits, spaces and `. _ / : = @ + , -`, starting with a letter or digit: enough for
 * `go test ./...`, `pnpm --filter @app/web test` or `make -C api check`, and nothing a shell reads
 * as more than one command (no `; | & $ \` ( ) < > ' "` or newline). The executor checks the same
 * pattern again before it joins them.
 */
export const CHECK_COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._/:=@+,-]*$/;

export const CheckCommand = z
  .string()
  .trim()
  .min(1, "a check command can't be empty")
  .max(
    CHECK_COMMAND_LIMITS.chars,
    `a check command is at most ${CHECK_COMMAND_LIMITS.chars} characters`,
  )
  .regex(
    CHECK_COMMAND_PATTERN,
    "a check command starts with a letter or digit and uses only letters, digits, spaces and . _ / : = @ + , - (one command each: no ; | & $ quotes, brackets or redirects)",
  );
export type CheckCommand = z.infer<typeof CheckCommand>;

/** Empty: the checks detected from the repo (AI-685), else the default pnpm checks. */
export const CheckCommands = z
  .array(CheckCommand)
  .max(CHECK_COMMAND_LIMITS.commands, `at most ${CHECK_COMMAND_LIMITS.commands} check commands`);
export type CheckCommands = z.infer<typeof CheckCommands>;

/** The checks a project with none set runs: the executor's run before AI-670. */
export const DEFAULT_CHECK_COMMANDS: readonly string[] = [
  "pnpm run --if-present lint",
  "pnpm run --if-present typecheck",
  "pnpm run --if-present test",
  "pnpm run --if-present build",
];

/** The checks detected for a repo with a `go.mod` at its root (AI-685). */
export const GO_CHECK_COMMANDS: readonly string[] = [
  "go vet ./...",
  "go test ./...",
  "go build ./...",
];

/**
 * The checks the control plane detected from the repo's root files for a project with none set
 * (AI-685, ADR-0446): written by the domain only, never a setting. `commands` empty: nothing
 * detected or the repo couldn't be read (`readFailed`), so the default checks run.
 */
export const DetectedChecks = z.object({
  /** The repo the files were read from; another repo reads again. */
  repo: z.string().max(200),
  commands: CheckCommands,
  readFailed: z.boolean().default(false),
  /** When the files were read: the cache's age. */
  at: Timestamp,
});
export type DetectedChecks = z.infer<typeof DetectedChecks>;

/** Where the checks a project runs come from: its own, detected from its repo, or the default. */
export type ChecksSource = "own" | "detected" | "default";

/** The commands a project's agent tasks run, in order, and where they come from. */
export function checksRunOf(project: {
  checkCommands?: readonly string[];
  detectedChecks?: DetectedChecks | null;
}): { commands: string[]; source: ChecksSource } {
  const own = project.checkCommands ?? [];
  if (own.length > 0) return { commands: [...own], source: "own" };
  const detected = project.detectedChecks?.commands ?? [];
  if (detected.length > 0) return { commands: [...detected], source: "detected" };
  return { commands: [...DEFAULT_CHECK_COMMANDS], source: "default" };
}

/** The commands a project's agent tasks run: its own, else detected from its repo, else the default. */
export function checkCommandsOf(project: {
  checkCommands?: readonly string[];
  detectedChecks?: DetectedChecks | null;
}): string[] {
  return checksRunOf(project).commands;
}

/**
 * The project's end-to-end test command (AI-856): what the integrator runs. One command, the same
 * rules as a check command; empty means none is set, and the project shows `E2E_COMMAND_MISSING`.
 */
export const E2eCommand = z.union([z.literal(""), CheckCommand]);
export type E2eCommand = z.infer<typeof E2eCommand>;

export const E2E_COMMAND_MISSING = "e2e command missing";

/** The warning a project shows while it has no e2e command, else null. */
export function e2eCommandWarning(project: { e2eCommand?: string }): string | null {
  return (project.e2eCommand ?? "") === "" ? E2E_COMMAND_MISSING : null;
}

/** Spread into `Project`; projects stored before AI-670 read as `[]` (the default checks). */
export const projectCheckCommandFields = {
  checkCommands: CheckCommands.default([]),
  /** Projects stored before AI-856 read as "" (none set). */
  e2eCommand: E2eCommand.default(""),
  /** AI-685: null until a task start detects them; storage only, never in `ProjectSettings`. */
  detectedChecks: DetectedChecks.nullable().default(null),
};

/** Spread into `ProjectPatch`: no default, so a patch of another field can't reset it. */
export const projectCheckCommandPatch = {
  checkCommands: CheckCommands.optional(),
  e2eCommand: E2eCommand.optional(),
  /** Set only by the domain at a task start (AI-685), never through `ProjectSettings`. */
  detectedChecks: DetectedChecks.nullable().optional(),
};
