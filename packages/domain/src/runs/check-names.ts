import { CHECK_COMMAND_PATTERN } from "@andy/contracts";

/**
 * Which check names may title a standing ticket (AI-1557, ADR-0785). The name comes from a build
 * agent and the ticket goes to Up next, so a character filter isn't enough: ordinary prose passes
 * one. A name must be a make target or package script of the default branch, or a known check tool
 * with a subcommand and flags from fixed lists.
 */

/** A command name past this length is too long for a ticket title. */
const MAX_NAME = 80;

export const MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);

/** Check tools a ticket may name, each with its subcommands; a tool with none takes only flags. */
const TOOLS = new Map<string, readonly string[]>([
  ...[
    "actionlint",
    "eslint",
    "gitleaks",
    "golangci-lint",
    "govulncheck",
    "jest",
    "mypy",
    "prettier",
    "pytest",
    "shellcheck",
    "staticcheck",
    "tsc",
    "vitest",
  ].map((tool): [string, string[]] => [tool, []]),
  ["go", ["build", "test", "vet"]],
  ["playwright", ["test"]],
  ["ruff", ["check", "format"]],
  ["terraform", ["fmt", "test", "validate"]],
]);

/** Flags a tool's name may carry; none takes free text. */
const FLAG =
  /^(--check|--coverage|--noEmit|-check|-recursive|-race|-tags=(integration|e2e|emulator))$/;

/** The make targets and package scripts of the default branch: text that has been merged. */
export interface MergedNames {
  targets: ReadonlySet<string>;
  scripts: ReadonlySet<string>;
}

/** A listed tool with, where it takes one, a listed subcommand; every other word a listed flag. */
function isToolName([tool = "", ...rest]: string[]): boolean {
  const subcommands = TOOLS.get(tool);
  if (!subcommands) return false;
  if (subcommands.length === 0) return rest.every((w) => FLAG.test(w));
  const [subcommand = "", ...flags] = rest;
  return subcommands.includes(subcommand) && flags.every((w) => FLAG.test(w));
}

export function isCheckName(name: string, { targets, scripts }: MergedNames): boolean {
  if (name.length > MAX_NAME || !CHECK_COMMAND_PATTERN.test(name)) return false;
  const words = name.split(" ");
  const [first = "", second = ""] = words;
  if (first === "make") return words.length === 2 && targets.has(second);
  const managed = MANAGERS.has(first);
  if (managed && words.length === 2 && scripts.has(second)) return true;
  return isToolName(managed ? words.slice(1) : words);
}
