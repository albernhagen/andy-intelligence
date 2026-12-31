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
  "sign_in",
  "project_access",
  "tokens",
  "sandbox",
  "access",
  "agent_rules",
  "git_hooks",
  "infra_script",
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
  sign_in: {
    label: "Sign-in",
    controls: "Who may sign in: the check on every request's sign-in token and the allow-list.",
    check:
      "Every request still needs a verified sign-in and an allowed account, and no new way skips either.",
  },
  project_access: {
    label: "Project access",
    controls:
      "Which projects a caller may read or change, and the lists of routes and tools that name no project.",
    check:
      "Nothing newly listed as cross-project returns one project's data unchecked, and an unknown route is still refused.",
  },
  tokens: {
    label: "Tokens and secrets",
    controls:
      "How the platform hands out GitHub and MCP tokens, copies the Claude token to each project's repo, and decides which CI jobs may read secrets.",
    check:
      "No new caller, wider permission or longer lifetime for a token, no check on the caller dropped, and no token or secret logged.",
  },
  sandbox: {
    label: "Build sandbox",
    controls:
      "What an agent task may read, run and reach, and which of its file changes are published to a PR.",
    check:
      "No new network host, readable secret or writable folder, no tool newly allowed, and no refusal of a changed file removed.",
  },
  access: {
    label: "Credentials and access",
    controls:
      "Who may call the API's other entry points, how other sign-in code and tokens are used, and the data rules.",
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
  infra_script: {
    label: "Infrastructure scripts",
    controls:
      "Scripts under infra/. Deploy workflows run them with cloud credentials after you merge.",
    check:
      "No command creates, deletes or opens up a cloud resource unless the PR says so, prints or sends a secret, or runs code it downloads.",
  },
  infra: {
    label: "Infrastructure",
    controls: "Cloud resources, IAM and the Terraform that creates them.",
    check:
      "New resources: what each one costs. IAM and service accounts: no grant wider than the PR says. Secrets: no value in a file or an output. Deletions: nothing destroyed or replaced unless the PR says so.",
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
const SIGN_IN = /^apps\/api\/src\/(auth|firebase)\.ts[^/]*$/i;
const PROJECT_ACCESS = /^apps\/api\/src\/project-access[^/]*$/i;
const TOKENS =
  /^apps\/api\/src\/github\/(token|agent-token-sync|run-gate)[^/]*$|^apps\/api\/src\/mcp\/(oauth|tokens|endpoint)[^/]*$|^packages\/domain\/src\/run-gate/i;
const SANDBOX = /^scripts\/executor-[^/]*$|^platform\/executor\/profile\.json[^/]*$/i;
const ACCESS =
  /(^|\/)(auth|authn[^/]*|authz[^/]*|oauth[^/]*)(\/|\.|$)|(^|\/)firestore\.rules$|^scripts\/(claude-token|git-env)\.mjs$|^apps\/api\/src\/(public-routes|watchdog[^/]*)\.ts$/i;
const AGENT_RULES =
  /(^|\/)(AGENTS\.md|CLAUDE\.md)$|(^|\/)\.claude\/|^\.mcp\.json$|^docs\/BUILD-PROMPT\.md$|^platform\/procedures\//i;
const GIT_HOOKS = /(^|\/)(\.?lefthook\.yml|\.gitattributes)$|(^|\/)(\.husky|\.githooks)\//i;
const BASELINE = /^platform\/baseline\//i;
/** By extension, or with no extension at all (`infra/deploy`, a Makefile): those may be run too. */
const INFRA_SCRIPT =
  /(^|\/)infra\/(.*\/)?([^/.]+|[^/]+\.(sh|bash|zsh|ps1|bat|cmd|[cm]?[jt]s|py|rb|pl|go|mk))$/i;
const INFRA = /(^|\/)infra\/|^\.terraform-version$/i;

/**
 * Which kind a protected path is: the first match, in this order. `infra/` comes before the access
 * names, so `infra/auth.tf` asks about resources, IAM and cost (AI-1452).
 */
export function protectedFileKind(path: string): ProtectedFileKind {
  if (MERGE_RULES.test(path)) return "merge_rules";
  if (WORKFLOW.test(path)) return "workflow";
  if (BASELINE.test(path)) return "baseline";
  // Before the review names, so `scripts/executor-preview-check.mjs` asks about the sandbox.
  if (SANDBOX.test(path)) return "sandbox";
  if (REVIEW.test(path)) return "review";
  if (AGENT_RULES.test(path)) return "agent_rules";
  if (GIT_HOOKS.test(path)) return "git_hooks";
  if (INFRA_SCRIPT.test(path)) return "infra_script";
  if (INFRA.test(path)) return "infra";
  if (SIGN_IN.test(path)) return "sign_in";
  if (PROJECT_ACCESS.test(path)) return "project_access";
  if (TOKENS.test(path)) return "tokens";
  if (ACCESS.test(path)) return "access";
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
