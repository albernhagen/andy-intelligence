import type { Project } from "@andy/contracts";

/**
 * A project's setup checklist (AI-95: M5.15, from AI-65's closed list): five steps a project
 * needs before agents work it unattended. Pure: the API gathers the repo facts through the
 * `CodeHost` port and this decides each item. Nothing here does a step (out of scope).
 */

export const SETUP_ITEMS = {
  repo_connected: "Repo connected",
  baseline_merged: "Platform files merged",
  deploy_proven: "Deploy proven",
  threat_model_started: "Threat model started",
  budget_caps_set: "Budget caps set",
} as const;
export type SetupItemKey = keyof typeof SETUP_ITEMS;

/** `unknown`: the repo couldn't be read, so we can't say (never shown as done). */
export type SetupItemStatus = "done" | "missing" | "unknown" | "not_yet";

export interface SetupItem {
  key: SetupItemKey;
  label: string;
  status: SetupItemStatus;
  /** What's left, or why it's unknown; null when done. */
  detail: string | null;
}

export interface SetupChecklist {
  /** The repo checked: the project's first; null when it has none. */
  repo: string | null;
  /** Every item done: the project page hides the checklist. */
  complete: boolean;
  items: SetupItem[];
}

/**
 * The platform-owned files of `platform/baseline/manifest.json` (ADR-0031, ADR-0038): all present on
 * the default branch means the platform files PR merged. A domain test keeps this list equal to the
 * manifest, so a new managed file fails CI until it is added here. Files the manifest gives only
 * one deploy kind (`deployKind`, e.g. `deploy.yml`) aren't in every repo, so they aren't listed;
 * one every kind has from its own source (`dependabot.yml`) is. Files only for a repo with some
 * path (`ifRepoHas`, e.g. `eslint-split.mjs` in a pnpm workspace: AI-681) aren't listed either.
 */
export const BASELINE_FILES = [
  ".github/workflows/ci.yml",
  ".github/workflows/context-budget-trim.yml",
  ".github/workflows/secret-scan.yml",
  ".github/workflows/security-scans.yml",
  ".github/workflows/security-review.yml",
  ".github/workflows/adversarial-review.yml",
  ".github/workflows/adversarial-review-rerun.yml",
  ".github/workflows/dependabot-auto-merge.yml",
  ".github/workflows/release-note.yml",
  ".github/workflows/repeated-problems.yml",
  ".github/workflows/check-time.yml",
  ".github/workflows/e2e.yml",
  ".github/workflows/e2e-screenshots.yml",
  ".github/workflows/e2e-stress.yml",
  ".github/workflows/agent-run.yml",
  ".github/workflows/system-security-review.yml",
  ".github/workflows/review-dispatch.yml",
  ".github/dependabot.yml",
  ".github/pull_request_template.md",
  ".prettierrc.json",
  "eslint.preset.js",
  "tsconfig.strict.json",
  "lefthook.yml",
  ".claude/settings.json",
  "scripts/format-edited-file.mjs",
  "scripts/glossary.mjs",
  "docs/plain-writing.md",
  "docs/pre-push-review.md",
  "docs/ui-critique.md",
] as const;

/**
 * Managed files the manifest gives only to a repo with some path (`ifRepoHas`, AI-681). Not in
 * `BASELINE_FILES` (not every repo has them), but still platform files a project can't change.
 * A domain test keeps this list equal to the manifest's `ifRepoHas` entries.
 */
export const CONDITIONAL_BASELINE_FILES = [
  "scripts/eslint-split.mjs",
  ".golangci.yml",
  "scripts/go-lint.mjs",
] as const;

/**
 * The repo the platform files come from (`platform/baseline/manifest.json` `source`; a domain test
 * keeps them equal). No platform files PR comes to it: it holds each file at its manifest `from`
 * path, so its setup reads a file there as present (AI-747).
 */
export const BASELINE_SOURCE_REPO = "albernhagen/andy-intelligence";

/**
 * The every-repo platform files the source repo keeps somewhere else (manifest `from` ≠ `path`;
 * a domain test keeps them equal). Every other one it holds at the same path.
 */
export const BASELINE_SOURCE_PATHS: Readonly<Record<string, string>> = {
  ".github/workflows/e2e.yml": "template/.github/workflows/e2e.yml",
  ".github/workflows/e2e-screenshots.yml": "template/.github/workflows/e2e-screenshots.yml",
  ".github/workflows/agent-run.yml": "template/.github/workflows/agent-run.yml",
  ".github/workflows/system-security-review.yml":
    "template/.github/workflows/system-security-review.yml",
  ".github/workflows/review-dispatch.yml": "template/.github/workflows/review-dispatch.yml",
  ".github/dependabot.yml": "template/.github/dependabot.yml",
  ".github/pull_request_template.md": "template/.github/pull_request_template.md",
  "docs/plain-writing.md": "platform/procedures/plain-writing.md",
  "docs/pre-push-review.md": "platform/procedures/pre-push-review.md",
  "docs/ui-critique.md": "platform/procedures/ui-critique.md",
};

/** Whether `repo` (owner/name, any case) is the platform files' source repo. */
export function isBaselineSource(repo: string): boolean {
  return repo.toLowerCase() === BASELINE_SOURCE_REPO.toLowerCase();
}

/** Whether `path` is a baseline-managed file in any repo that has it (every-repo or conditional). */
export function isBaselineFile(path: string): boolean {
  return (
    (BASELINE_FILES as readonly string[]).includes(path) ||
    (CONDITIONAL_BASELINE_FILES as readonly string[]).includes(path)
  );
}

/** The starter file every managed repo starts its threat model in (ADR-0025). */
export const THREAT_MODEL_PATH = "docs/security/threat-model.md";

/**
 * Until M6: Dev → prod releases supplies a deploy fact. Budget caps read the same while the
 * project has no `monthlyBudgetUsd`: nothing sets it yet, and ADR-0028's per-project budgets
 * come with the deploy scaffold.
 */
export const NOT_YET_M6 = "not yet (M6: Dev → prod releases)";

/**
 * The items that wait on M6: Dev → prod releases. Hidden from the checklist (web page and MCP
 * `project_setup`) until M6 can make them done, so a project isn't held "incomplete" by steps
 * nobody can do yet. Re-enable: set this to true (one line; the tests pass `true` already).
 */
export const M6_ITEMS: readonly SetupItemKey[] = ["deploy_proven", "budget_caps_set"];
export const SHOW_M6_ITEMS = false;

/** What the API could learn about the project's first repo. */
export type RepoFacts =
  | { kind: "read"; repo: string; missingBaselineFiles: string[]; threatModel: boolean }
  | { kind: "no_repo" }
  | { kind: "not_installed"; repo: string }
  | { kind: "error"; repo: string; error: string };

/** How many missing platform files the detail names before "and N more". */
const NAMED_FILES = 3;

export function setupChecklist(
  project: Pick<Project, "repos" | "monthlyBudgetUsd">,
  facts: RepoFacts,
  deployProven = false,
  showM6Items = SHOW_M6_ITEMS,
): SetupChecklist {
  const all: SetupItem[] = [
    item("repo_connected", repoConnected(facts)),
    item("baseline_merged", repoFile(facts, baselineMerged)),
    item(
      "deploy_proven",
      deployProven ? { status: "done", detail: null } : { status: "not_yet", detail: NOT_YET_M6 },
    ),
    item(
      "threat_model_started",
      repoFile(facts, (f) =>
        f.threatModel
          ? { status: "done", detail: null }
          : { status: "missing", detail: `no ${THREAT_MODEL_PATH} on the default branch` },
      ),
    ),
    item(
      "budget_caps_set",
      project.monthlyBudgetUsd === null
        ? { status: "not_yet", detail: NOT_YET_M6 }
        : { status: "done", detail: null },
    ),
  ];
  const items = showM6Items ? all : all.filter((i) => !M6_ITEMS.includes(i.key));
  return {
    repo: facts.kind === "no_repo" ? null : facts.repo,
    complete: items.every((i) => i.status === "done"),
    items,
  };
}

type Verdict = Pick<SetupItem, "status" | "detail">;

function item(key: SetupItemKey, verdict: Verdict): SetupItem {
  return { key, label: SETUP_ITEMS[key], ...verdict };
}

function repoConnected(facts: RepoFacts): Verdict {
  switch (facts.kind) {
    case "read":
      return { status: "done", detail: null };
    case "no_repo":
      return { status: "missing", detail: "no repo registered on this project" };
    case "not_installed":
      return {
        status: "missing",
        detail: `the GitHub App isn't connected or installed on ${facts.repo}`,
      };
    case "error":
      return { status: "unknown", detail: `couldn't read ${facts.repo}: ${facts.error}` };
  }
}

/** Items read from the repo: unknown, never done, when it couldn't be read. */
function repoFile(
  facts: RepoFacts,
  decide: (f: Extract<RepoFacts, { kind: "read" }>) => Verdict,
): Verdict {
  switch (facts.kind) {
    case "read":
      return decide(facts);
    case "no_repo":
      return { status: "unknown", detail: "no repo to read" };
    case "not_installed":
      return { status: "unknown", detail: `can't read ${facts.repo}: the App isn't installed` };
    case "error":
      return { status: "unknown", detail: `couldn't read ${facts.repo}: ${facts.error}` };
  }
}

function baselineMerged(facts: Extract<RepoFacts, { kind: "read" }>): Verdict {
  const missing = facts.missingBaselineFiles;
  if (missing.length === 0) return { status: "done", detail: null };
  const named = missing.slice(0, NAMED_FILES).join(", ");
  const more = missing.length > NAMED_FILES ? ` and ${missing.length - NAMED_FILES} more` : "";
  return { status: "missing", detail: `missing ${named}${more}` };
}
