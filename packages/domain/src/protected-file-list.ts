/**
 * "Protected files: Andy reviews" (AI-733, ADR-0388): the one list every surface shows for a PR
 * that changes files only Andy merges. Files are grouped by kind, each listed once, at most
 * `PROTECTED_LIST_MAX` in all, with a count of the rest. Pure: the caller passes the paths the
 * gate or the merge verdict found.
 */

export const PROTECTED_FILE_KINDS = ["workflow", "agent_rules", "git_hooks", "other"] as const;
export type ProtectedFileKind = (typeof PROTECTED_FILE_KINDS)[number];

/** Files listed in all, across kinds. */
export const PROTECTED_LIST_MAX = 50;

export interface ProtectedFileList {
  /** Non-empty kinds only, in `PROTECTED_FILE_KINDS` order. */
  groups: { kind: ProtectedFileKind; files: string[] }[];
  /** Distinct files left out past `PROTECTED_LIST_MAX`. */
  more: number;
}

const WORKFLOW = /(^|\/)\.github\/workflows\//i;
const AGENT_RULES =
  /(^|\/)(AGENTS\.md|CLAUDE\.md)$|(^|\/)\.claude\/|^\.mcp\.json$|^docs\/BUILD-PROMPT\.md$|^platform\/procedures\//i;
const GIT_HOOKS = /(^|\/)(\.?lefthook\.yml|\.gitattributes)$|(^|\/)(\.husky|\.githooks)\//i;

/** Which kind a protected path is. */
export function protectedFileKind(path: string): ProtectedFileKind {
  if (WORKFLOW.test(path)) return "workflow";
  if (AGENT_RULES.test(path)) return "agent_rules";
  if (GIT_HOOKS.test(path)) return "git_hooks";
  return "other";
}

/** The grouped list: blanks dropped, each path once (first seen wins), the first 50 kept. */
export function protectedFileList(paths: readonly string[]): ProtectedFileList {
  const unique = [...new Set(paths.map((p) => p.trim()).filter((p) => p.length > 0))];
  const shown = unique.slice(0, PROTECTED_LIST_MAX);
  const groups = PROTECTED_FILE_KINDS.map((kind) => ({
    kind,
    files: shown.filter((p) => protectedFileKind(p) === kind),
  })).filter((g) => g.files.length > 0);
  return { groups, more: unique.length - shown.length };
}
