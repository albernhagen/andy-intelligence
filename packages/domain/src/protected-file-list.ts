/**
 * "Protected files: Andy reviews" (AI-733, ADR-0388): the one list every surface shows for a PR
 * that changes files only Andy merges. Files are grouped by kind, each listed once, at most
 * `PROTECTED_LIST_MAX` in all, with a count of the rest. AI-1366 (ADR-0659): each kind says what
 * those files control and what to check, so Andy's review is about the risk that kept the PR for
 * him. Pure: the caller passes the paths the gate or the merge verdict found.
 */

export const PROTECTED_FILE_KINDS = [
  "workflow",
  "merge_rules",
  "baseline",
  "review",
  "access",
  "agent_rules",
  "git_hooks",
  "infra",
  "other",
] as const;
export type ProtectedFileKind = (typeof PROTECTED_FILE_KINDS)[number];

/** What a kind of protected file controls and what Andy checks, for a reader with no context. */
export interface ProtectedFileAsk {
  label: string;
  controls: string;
  check: string;
}

/** The one place the ask text lives: web and MCP both read it. */
export const PROTECTED_FILE_ASK: Record<ProtectedFileKind, ProtectedFileAsk> = {
  workflow: {
    label: "Workflows and CI",
    controls:
      "What CI runs and which secrets and permissions each job gets. The agent reviews skip these files, so you are their only reviewer.",
    check:
      "No new secret, wider permissions, new trigger or third-party action that isn't pinned to a commit, and no check made weaker or skipped.",
  },
  merge_rules: {
    label: "Merge rules",
    controls: "Which PRs merge without you: the merge check, CODEOWNERS and the branch rules.",
    check: "Nothing that used to wait for you now merges on its own unless the PR says why.",
  },
  baseline: {
    label: "Managed project files",
    controls:
      "What the platform writes into every managed project's repo: its workflows, hooks and settings.",
    check:
      "Every managed project still gets the same checks and reviews, and no file it writes gives a job more secrets or permissions.",
  },
  review: {
    label: "Review steps",
    controls:
      "How the review agents judge a PR: their prompts, scripts and actions. The agent reviews skip their own scripts and actions.",
    check: "No finding is dropped, downgraded or hidden, and nothing passes without being read.",
  },
  access: {
    label: "Credentials and access",
    controls:
      "Who may call the API, which projects a caller sees, how tokens are made and handed out, the data rules and the build sandbox's permissions.",
    check:
      "No caller, project or task gets more access than before, and no token or secret is logged or passed on.",
  },
  agent_rules: {
    label: "Agent rules",
    controls: "What every agent is told to do and may do in this repo.",
    check: "No rule that keeps agents away from protected files, secrets or merges is removed.",
  },
  git_hooks: {
    label: "Git hooks",
    controls: "Commands that run on your computer when you commit, push or pull.",
    check: "Every command is one the repo already uses; nothing downloads or sends anything.",
  },
  infra: {
    label: "Infrastructure",
    controls: "Cloud resources, IAM and the Terraform that creates them.",
    check: "Nothing is destroyed or replaced, and no IAM grant is wider than the PR says.",
  },
  other: {
    label: "Other",
    controls: "Files on the project's own list of what you merge.",
    check: "The change does only what the PR says.",
  },
};

/** Files listed in all, across kinds. */
export const PROTECTED_LIST_MAX = 50;

export interface ProtectedFileList {
  /** Non-empty kinds only, in `PROTECTED_FILE_KINDS` order, each with its ask. */
  groups: ({ kind: ProtectedFileKind; files: string[] } & ProtectedFileAsk)[];
  /** Distinct files left out past `PROTECTED_LIST_MAX`. */
  more: number;
}

const WORKFLOW = /(^|\/)\.github\//i;
const MERGE_RULES =
  /(^|\/)CODEOWNERS$|^packages\/domain\/src\/(gate|merge-)[^/]*$|^platform\/baseline\/github\//i;
const REVIEW =
  /^platform\/procedures\/(adversarial-review|security-review|threat-model)|^scripts\/(.*\/)?[^/]*review[^/]*$|^platform\/actions\//i;
const ACCESS =
  /(^|\/)(auth|authn[^/]*|authz[^/]*|oauth[^/]*)(\/|\.|$)|(^|\/)firestore\.rules$|^platform\/executor\/profile\.json$|^packages\/domain\/src\/run-gate|^scripts\/(claude-token|git-env|executor-sandbox)\.mjs$|^apps\/api\/src\/(project-access|public-routes|watchdog[^/]*)\.ts$|^apps\/api\/src\/github\/(token|agent-token-sync)\.ts$|^apps\/api\/src\/mcp\/(oauth|tokens|endpoint)\.ts$/i;
const AGENT_RULES =
  /(^|\/)(AGENTS\.md|CLAUDE\.md)$|(^|\/)\.claude\/|^\.mcp\.json$|^docs\/BUILD-PROMPT\.md$|^platform\/procedures\//i;
const GIT_HOOKS = /(^|\/)(\.?lefthook\.yml|\.gitattributes)$|(^|\/)(\.husky|\.githooks)\//i;
const BASELINE = /^platform\/baseline\//i;
const INFRA = /(^|\/)infra\/|^\.terraform-version$/i;

/** Which kind a protected path is: the first match, in this order. */
export function protectedFileKind(path: string): ProtectedFileKind {
  if (MERGE_RULES.test(path)) return "merge_rules";
  if (WORKFLOW.test(path)) return "workflow";
  if (BASELINE.test(path)) return "baseline";
  if (REVIEW.test(path)) return "review";
  if (ACCESS.test(path)) return "access";
  if (AGENT_RULES.test(path)) return "agent_rules";
  if (GIT_HOOKS.test(path)) return "git_hooks";
  if (INFRA.test(path)) return "infra";
  return "other";
}

/** The grouped list: blanks dropped, each path once (first seen wins), the first 50 kept. */
export function protectedFileList(paths: readonly string[]): ProtectedFileList {
  const unique = [...new Set(paths.map((p) => p.trim()).filter((p) => p.length > 0))];
  const shown = unique.slice(0, PROTECTED_LIST_MAX);
  const groups = PROTECTED_FILE_KINDS.map((kind) => ({
    kind,
    files: shown.filter((p) => protectedFileKind(p) === kind),
    ...PROTECTED_FILE_ASK[kind],
  })).filter((g) => g.files.length > 0);
  return { groups, more: unique.length - shown.length };
}
