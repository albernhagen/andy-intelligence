import { CHECK_COMMAND_PATTERN } from "@andy/contracts";

/**
 * Which check names may title a standing ticket (AI-1557, ADR-0785, ADR-0796). The name comes from
 * a build agent and the ticket goes to Up next, so a character filter isn't enough: ordinary prose
 * passes one. A name must be one of the project's own check commands, a make target or package
 * script of the default branch that reads as a check (never a deploy or release, AI-1576), or a
 * known check tool with a subcommand and flags from fixed lists.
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

/** A target or script is a check only when the first word of its name is one of these. */
const CHECK_WORDS: ReadonlySet<string> = new Set([
  "check",
  "e2e",
  "fmt",
  "lint",
  "staticcheck",
  "test",
  "typecheck",
  "vet",
]);
/**
 * And nothing in it says it acts on something: `test-and-deploy` is no check. Found anywhere in the
 * name, so `deployStaging`, `redeploy` and `publishes` count.
 */
const ACTS = /deploy|destroy|migrat|promot|publish|push|releas|roll[^a-z0-9]?back/i;
/** These two only where a word starts: `relationships` and `application` act on nothing. */
const ACTS_AT_START = /^(re)?(appl(y|ie)|ship)/i;

/** `test`, `lint:changed`, `check-fonts`: a name's words are its runs of letters and digits. */
function readsAsCheck(name: string): boolean {
  const [first = ""] = name.split(/[^A-Za-z0-9]+/);
  // `andShip` is two words here.
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/);
  return CHECK_WORDS.has(first) && !ACTS.test(name) && !words.some((w) => ACTS_AT_START.test(w));
}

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

/** `own`: the project's check commands as written, paths kept; a name from them is whole. */
export function isCheckName(
  name: string,
  { targets, scripts }: MergedNames,
  own: ReadonlySet<string>,
): boolean {
  if (name.length > MAX_NAME || !CHECK_COMMAND_PATTERN.test(name)) return false;
  if (own.has(name)) return true;
  const words = name.split(" ");
  const [first = "", second = ""] = words;
  if (first === "make") return words.length === 2 && targets.has(second) && readsAsCheck(second);
  const managed = MANAGERS.has(first);
  if (managed && words.length === 2 && scripts.has(second) && readsAsCheck(second)) return true;
  return isToolName(managed ? words.slice(1) : words);
}
