/**
 * The two path lists the merge verdict applies (ADR-0124, AI-215): the one place they are kept.
 * The coordinator procedure and CODEOWNERS (AI-217) cite this file instead of restating them.
 * Globs: `*` within a segment, `**` across segments, case-insensitive (see `globToRegExp`).
 */

/**
 * Kept kinds (ADR-0124, narrowed by ADR-0224 and ADR-0296): Andy merges these in every mode.
 * "Who merges": the agent rules and the merge code. "What judges a PR": CI, the baseline's GitHub
 * settings, file lists and settings engine, CODEOWNERS, the review scripts, the procedures that
 * judge a PR or steer a write step, and the gate. The documents that describe the merge rule,
 * evals, the coordinator procedure, read-only procedures and the rest of the baseline's code are
 * not kept.
 * PRs that need Andy's hands (Terraform apply, a secret, an external account) and doubt stay
 * procedural; `infra/**` here covers the first.
 */
export const KEPT_PATHS: readonly string[] = [
  // Who merges. AI-1326: agent rules files in any folder, not just the root.
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "packages/domain/src/merge-*",
  // What judges a PR.
  "**/.github/**",
  // ADR-0202: the agent permission profile, which baseline update PRs write in managed repos.
  "**/.claude/settings*.json",
  // ADR-0608: the rest of what a review job runs, so a PR the secrets check keeps from the agent
  // reviews always waits for Andy (SECRETS_CHECK_PATHS in run-gate.ts).
  ".mcp.json",
  "scripts/git-env.mjs",
  "**/CODEOWNERS",
  "platform/actions/**",
  // ADR-0224: the baseline's GitHub settings, the lists of what it carries, and the CLI and engine
  // that write settings and secrets; its pure plan and format modules, tests and catch-up.json
  // are not kept.
  "platform/baseline/github/**",
  "platform/baseline/baseline.mjs",
  "platform/baseline/files.mjs",
  "platform/baseline/github.mjs",
  "platform/baseline/onboard.mjs",
  "platform/baseline/manifest.json",
  "platform/baseline/parity.json",
  // ADR-0224: the procedures that judge or merge a PR, and the write steps' prompts; read-only
  // product-step prompts are not kept.
  "platform/procedures/adversarial-review*",
  "platform/procedures/security-review*",
  "platform/procedures/threat-model.md",
  "platform/procedures/ship-pr.md",
  "platform/procedures/verify*",
  "platform/procedures/build*",
  "platform/procedures/fix*",
  "platform/procedures/sync*",
  "scripts/review-*",
  "packages/domain/src/gate*",
  // Needs Andy's hands.
  "infra/**",
  ".terraform-version",
];

/**
 * The high-risk list (ADR-0092's table, as paths): in `low-risk` mode a PR touching any of these
 * waits for Andy. Rows that need judgement beyond a path (a new dependency, a major bump, a
 * loosened rule) are covered by listing the files they live in.
 */
export const HIGH_RISK_PATHS: readonly string[] = [
  // CI and infra, deploy and release.
  "**/.github/**",
  "infra/**",
  ".terraform-version",
  "platform/actions/**",
  "platform/baseline/**",
  "**/Dockerfile",
  // Access: sign-in, the allow-list, permissions, IAM, credentials, outside entry points.
  "**/auth/**",
  "**/auth.*",
  "**/oauth*",
  "**/oauth*/**",
  "**/permission*",
  "**/permission*/**",
  "apps/api/src/project-access*",
  "apps/api/src/github/**",
  "apps/api/src/webhook*",
  // Data: rules, the schema version, migrations.
  "**/firestore.rules",
  "packages/store/src/index.ts",
  "packages/store/src/firestore.ts",
  "**/migration*",
  "**/migration*/**",
  // Review and merge, the executor sandbox, the schemas the executor reads.
  "scripts/review-*",
  "scripts/executor-*",
  "platform/executor/**",
  "packages/contracts/**",
  "packages/domain/src/gate*",
  "packages/domain/src/merge-*",
  "packages/domain/src/dispatch-caps*",
  // Rules for agents.
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "docs/BUILD-PROMPT.md",
  "**/.claude/**",
  "context-budget.json",
  "**/CODEOWNERS",
  "platform/procedures/**",
  "docs/runbooks/coordinating-sessions.md",
  // Dependencies.
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/.npmrc",
  // Decisions: security docs always; ADRs, runbooks and design docs are checked as docs-only PRs
  // (`DOCS_ONLY_HIGH_RISK_PATHS`), since a ticket's PR may change them to record what it does.
  "docs/security/**",
];

/**
 * ADR-0561 (AI-1159): the high-risk "Dependencies" rows a Dependabot PR in the npm class (ADR-0116:
 * patches and 1.0+ minors, manifests and lockfiles only, its own signed commits) may change in
 * `low-risk` mode. `.npmrc` stays high risk: the npm class never changes it.
 */
export const NPM_CLASS_HIGH_RISK_PATHS: readonly string[] = [
  "**/package.json",
  "**/pnpm-lock.yaml",
];

/** High risk only when every changed file is under `docs/` (ADR-0092 row "Decisions"). */
export const DOCS_ONLY_HIGH_RISK_PATHS: readonly string[] = [
  "docs/architecture/adr/**",
  "docs/runbooks/**",
  "docs/architecture/*.md",
];
