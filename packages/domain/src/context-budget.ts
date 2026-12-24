/**
 * Would a PR that rewrites one file pass the repo's context budget check (AI-900)? The same rules
 * as `scripts/context-budget.mjs` on a pull request (ADR-0046, AI-143, AI-344), which every
 * managed repo runs too: the first budget whose pattern matches the path applies; `"warn": true`
 * never fails; a file that exists on the base may grow by at most half the room left,
 * floor((max - base) / 2), in lines and in words; a new file must fit its budget. Without a
 * `context-budget.json`, the script's defaults apply. Keep the two in step.
 */

import type { CodeHost, Repo } from "@andy/contracts";
import { DomainError, OverBudget } from "./errors";

export interface ContextBudget {
  pattern: string;
  maxLines?: number;
  maxWords?: number;
  warn?: boolean;
}

/** The repo-root file the check reads its budgets from. */
export const CONTEXT_BUDGET_FILE = "context-budget.json";

/** The script's `DEFAULT_BUDGETS`, used when the repo has no budget file. */
export const DEFAULT_CONTEXT_BUDGETS: readonly ContextBudget[] = [
  { pattern: "**/AGENTS.md", maxLines: 200 },
  { pattern: "**/CLAUDE.md", maxLines: 200 },
];

/** The script's minimal glob: `**` spans directories (including none), `*` stays within one. */
function globToRegExp(pattern: string): RegExp {
  const re = pattern
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => {
      if (part === "**/") return "(?:.*/)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${re}$`);
}

/** Lines (trailing newlines ignored) and whitespace-separated words, as the script counts them. */
export function measureText(text: string): { lines: number; words: number } {
  const trimmed = text.replace(/\n+$/, "");
  return {
    lines: trimmed === "" ? 0 : trimmed.split("\n").length,
    words: (text.match(/\S+/g) ?? []).length,
  };
}

/**
 * The budgets in a `context-budget.json` text; null text: the defaults. Throws when the file
 * isn't the shape the script accepts (the script then fails every PR).
 */
export function parseBudgets(text: string | null): readonly ContextBudget[] {
  if (text === null) return DEFAULT_CONTEXT_BUDGETS;
  const parsed: unknown = JSON.parse(text);
  const budgets = (parsed as { budgets?: unknown } | null)?.budgets;
  const valid =
    Array.isArray(budgets) &&
    budgets.every((b: unknown) => {
      if (typeof b !== "object" || b === null) return false;
      const { pattern, maxLines, maxWords, warn } = b as Record<string, unknown>;
      return (
        typeof pattern === "string" &&
        (Number.isInteger(maxLines) || Number.isInteger(maxWords)) &&
        (warn === undefined || typeof warn === "boolean")
      );
    });
  if (!valid) throw new Error(`${CONTEXT_BUDGET_FILE} lists no valid "budgets"`);
  return budgets as ContextBudget[];
}

/**
 * Why a PR changing `path` from `base` (null: a new file) to `next` fails the budget check, or
 * null when it passes. The reason names the unit, the sizes and the allowance, as the check does.
 */
export function budgetFailure(
  budgets: readonly ContextBudget[],
  path: string,
  base: string | null,
  next: string,
): string | null {
  const budget = budgets.find((b) => globToRegExp(b.pattern).test(path));
  if (!budget || budget.warn === true) return null;
  const now = measureText(next);
  const units = [
    ["words", now.words, budget.maxWords],
    ["lines", now.lines, budget.maxLines],
  ] as const;
  if (base === null) {
    for (const [unit, size, max] of units) {
      if (max !== undefined && size > max) return `${path} would be ${size}/${max} ${unit}`;
    }
    return null;
  }
  const was = measureText(base);
  for (const [unit, size, max] of units) {
    const before = unit === "lines" ? was.lines : was.words;
    if (max === undefined || size <= before) continue;
    const allowed = Math.max(0, Math.floor((max - before) / 2));
    if (size - before > allowed) {
      return `${path} would grow ${size - before} ${unit}, from ${before} to ${size} of its ${max}; a PR may use at most half the room left, ${allowed} ${unit}`;
    }
  }
  return null;
}

/**
 * AI-900: refuses an Accept whose PR would fail the repo's own context budget check (here and in
 * managed repos, which run the same check), so no rules PR opens that can never pass. The
 * budgets come from the repo's default branch, the PR's base. Andy sees why and what to do.
 */
export async function requireWithinBudget(
  host: Pick<CodeHost, "readFile">,
  repo: Pick<Repo, "fullName" | "defaultBranch">,
  change: { path: string; base: string | null; next: string },
): Promise<void> {
  const config = await host.readFile(repo.fullName, CONTEXT_BUDGET_FILE, repo.defaultBranch);
  let budgets;
  try {
    budgets = parseBudgets(config);
  } catch {
    throw new DomainError(
      "not_acceptable",
      `Not opened: ${repo.fullName}'s ${CONTEXT_BUDGET_FILE} can't be read, so its context budget check fails every PR. Fix that file first.`,
    );
  }
  const failure = budgetFailure(budgets, change.path, change.base, change.next);
  if (failure) {
    throw new OverBudget(
      `Not opened: the PR would fail ${repo.fullName}'s context budget check (${failure}). Trim ${change.path} to make room, then accept again, or reject this proposal.`,
      change.path,
      failure,
    );
  }
}
