import { z } from "zod";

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

/** Empty: the default pnpm checks (`DEFAULT_CHECK_COMMANDS`). */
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

/** The commands a project's agent tasks run, in order: its own, else the default. */
export function checkCommandsOf(project: { checkCommands?: readonly string[] }): string[] {
  const own = project.checkCommands ?? [];
  return [...(own.length > 0 ? own : DEFAULT_CHECK_COMMANDS)];
}

/** Spread into `Project`; projects stored before AI-670 read as `[]` (the default checks). */
export const projectCheckCommandFields = {
  checkCommands: CheckCommands.default([]),
};

/** Spread into `ProjectPatch`: no default, so a patch of another field can't reset it. */
export const projectCheckCommandPatch = {
  checkCommands: CheckCommands.optional(),
};
