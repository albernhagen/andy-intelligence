/**
 * The two path lists the merge verdict applies (ADR-0124, AI-215): the one place they are kept.
 * The coordinator procedure and CODEOWNERS (AI-217) cite this file instead of restating them.
 * Globs: `*` within a segment, `**` across segments, case-insensitive (see `globToRegExp`).
 */

/**
 * Kept kinds (ADR-0124, narrowed by ADR-0224, ADR-0296 and ADR-0659): Andy merges these in every
 * mode. ADR-0659 keeps what decides what can merge, the review prompts, agent rules, infra,
 * and the files a PR's agent reviews skip (the secrets check's `SECRETS_CHECK_PATHS`), so a green
 * PR on them was judged by nobody but Andy. `KEPT_UNLESS_AUTOPILOT_PATHS` holds the rest only when
 * Autopilot is off. CODEOWNERS lists both lists: sync agents may edit neither, and fix agents only
 * a file the PR already changes (ADR-0731).
 * AI-1506 (ADR-0748) adds the files that grant access; both agent reviews read those too.
 * AI-1434 (ADR-0745): on Autopilot a `.github/workflows/` edit that adds no access leaves the list
 * once both reviews started from the default branch passed (`judgeWorkflows`).
 * PRs that need Andy's hands (Terraform apply, a secret, an external account) and doubt stay
 * procedural; the infra line here covers the first.
 */
export const KEPT_PATHS: readonly string[] = [
  // Who merges. AI-1326: agent rules files in any folder, not just the root.
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "packages/domain/src/merge-*",
  "packages/domain/src/gate*",
  // What judges a PR; the agent reviews skip these files (ADR-0608), so only Andy reviews them.
  "**/.github/**",
  "**/.claude/settings*.json",
  ".mcp.json",
  "scripts/git-env.mjs",
  "**/CODEOWNERS",
  "**/platform/actions/**",
  "scripts/review-*",
  "platform/baseline/github/**",
  "platform/procedures/adversarial-review*",
  "platform/procedures/security-review*",
  "platform/procedures/threat-model.md",
  // Needs Andy's hands. AI-1453: `infra/` in any folder, since a build may edit it there.
  "**/infra/**",
  ".terraform-version",
  // AI-1506 (ADR-0748): who may sign in, which project a caller sees, how tokens and secrets are
  // handed out, and what the build sandbox allows and publishes. A whole file name ends in `*` so a
  // repo without it gets no empty stand-in (`makeDenyFiles`), which `./auth` could resolve to.
  "scripts/executor-*",
  "platform/executor/profile.json*",
  "apps/api/src/auth.ts*",
  "apps/api/src/firebase.ts*",
  "apps/api/src/project-access*",
  "apps/api/src/github/token*",
  "apps/api/src/github/agent-token-sync*",
  "apps/api/src/github/run-gate*",
  "packages/domain/src/run-gate*",
  "apps/api/src/mcp/oauth*",
  "apps/api/src/mcp/tokens*",
  "apps/api/src/mcp/endpoint*",
];

/**
 * ADR-0659: kept only while a project's Autopilot is off: the baseline's engine and file lists
 * and the write steps' prompts. A PR on them is reviewed by both agent reviews, so on Autopilot
 * it merges on green checks like any other. They stay in CODEOWNERS, which also keeps sync agents
 * from editing them, and fix agents unless the PR already changes the file (ADR-0731,
 * `scripts/executor-profile.mjs`); the gate skips their CODEOWNERS lines on Autopilot (`decideGate`).
 */
export const KEPT_UNLESS_AUTOPILOT_PATHS: readonly string[] = [
  "platform/baseline/baseline.mjs",
  "platform/baseline/files.mjs",
  "platform/baseline/github.mjs",
  "platform/baseline/onboard.mjs",
  "platform/baseline/manifest.json",
  "platform/baseline/parity.json",
  "platform/procedures/ship-pr.md",
  "platform/procedures/verify*",
  "platform/procedures/build*",
  "platform/procedures/fix*",
  "platform/procedures/sync*",
];

/**
 * The high-risk list (ADR-0092's table, as paths): in `low-risk` mode a PR touching any of these
 * waits for Andy. Rows that need judgement beyond a path (a new dependency, a major bump, a
 * loosened rule) are covered by listing the files they live in.
 */
export const HIGH_RISK_PATHS: readonly string[] = [
  // CI and infra, deploy and release.
  "**/.github/**",
  "**/infra/**",
  ".terraform-version",
  "**/platform/actions/**",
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
 * `low-risk` mode, and the App's packages PR too (ADR-0706). `.npmrc` stays high risk: the npm class never changes it.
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
