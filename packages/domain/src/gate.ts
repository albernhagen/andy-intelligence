import type {
  ChangedFile,
  GateReason,
  HeadCheck,
  Listing,
  RequiredCheck,
  Run,
  TicketType,
} from "@andy/contracts";

/**
 * The review gate's rules (workflow.md §4.5, ADR-0050): pure functions over facts the host reports.
 * PR titles, descriptions and comments are never an input: the only PR-supplied strings here are
 * changed paths, and those are only matched against the lists below.
 */

/** Tooling and dependency files. Copy of `TOOLING_GLOBS` in scripts/executor-publish.mjs. */
export const TOOLING_GLOBS = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/pnpm-workspace.yaml",
  "**/lefthook.yml",
  "**/.lefthook.yml",
  "**/.gitattributes",
  "**/.nvmrc",
  "**/.node-version",
  "**/tsconfig*.json",
  "**/*.config.{js,cjs,mjs,ts,cts,mts,json}",
  "**/.prettierrc*",
  "**/.eslintrc*",
  "**/Makefile",
  "**/Dockerfile",
];

/**
 * Paths that always go to Andy, whatever a repo's CODEOWNERS says or its Autopilot (ADR-0296): CI,
 * the executor sandbox and the scripts that hold credentials, push, fetch procedures, report
 * results, fetch Go modules or delete files, the review scripts,
 * infrastructure, agent rules, data rules, the code host, the API's webhook, token and MCP sign-in
 * files, the gate and merge rules, and auth, payment and migration code by its usual names.
 */
export const PROTECTED_GLOBS = [
  // CI, deploy, infrastructure and the scripts that hold credentials or push.
  "**/.github/**",
  "**/CODEOWNERS",
  "infra/**",
  ".terraform-version",
  "platform/executor/**",
  "platform/actions/**",
  "platform/baseline/github/**",
  "platform/baseline/*.mjs",
  "platform/baseline/*.json",
  "platform/procedures/adversarial-review*",
  "platform/procedures/security-review*",
  "platform/procedures/build*",
  "platform/procedures/fix*",
  "platform/procedures/sync*",
  "scripts/review-*",
  "scripts/executor-profile*",
  "scripts/executor-sandbox*",
  "scripts/executor-credential*",
  "scripts/executor-publish*",
  "scripts/executor-procedure*",
  "scripts/executor-report*",
  "scripts/executor-go*",
  "scripts/executor-delete*",
  // Config that runs commands on Andy's machine or steers agents.
  ".mcp.json",
  "**/.claude/**",
  "**/.vscode/**",
  "**/.devcontainer/**",
  "**/.husky/**",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "docs/BUILD-PROMPT.md",
  "context-budget.json",
  // Data rules and the result schema the executor reads.
  "**/firestore.rules",
  "packages/store/src/index.ts",
  "packages/contracts/src/entities/executor.ts",
  // The code host, the API's webhook, token and MCP sign-in files, the gate and merge rules.
  "packages/github/**",
  "apps/api/src/github/webhooks.ts",
  "apps/api/src/github/token.ts",
  "apps/api/src/github/agent-token-sync.ts",
  "apps/api/src/github/connection.ts",
  "apps/api/src/mcp/endpoint.ts",
  "apps/api/src/mcp/index.ts",
  "apps/api/src/mcp/oauth.ts",
  "apps/api/src/mcp/tokens.ts",
  "apps/api/src/mcp/tools-merge.ts",
  "packages/domain/src/gate*",
  "packages/domain/src/merge-*",
  "packages/domain/src/dispatch-caps*",
  // Auth, payment and migration code by its usual names, as files or directories.
  "**/auth/**",
  "**/auth.*",
  "**/authn*",
  "**/authn*/**",
  "**/authz*",
  "**/authz*/**",
  "**/oauth*",
  "**/oauth*/**",
  "**/payment*",
  "**/payment*/**",
  "**/migration*",
  "**/migration*/**",
  "**/*.sql",
];

/**
 * Paths that go to Andy only when the project's Autopilot is off (ADR-0296): the rest of the
 * platform and its scripts, decision and security docs, contracts, the API's route wiring, GitHub
 * and MCP code, the dispatchers, project settings and the permission table. On Autopilot these
 * merge on green checks and both review agents.
 */
export const PROTECTED_UNLESS_AUTOPILOT_GLOBS = [
  "platform/**",
  "scripts/**",
  "docs/security/**",
  "docs/architecture/adr/**",
  "packages/contracts/**",
  "apps/api/src/github/**",
  "apps/api/src/app.ts",
  "apps/api/src/mcp/**",
  "packages/domain/src/*-dispatch*",
  "packages/domain/src/projects*",
  "**/permission*",
  "**/permission*/**",
];

/** Where the code host looks for CODEOWNERS. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/** The review agents' check runs: required on every PR, even if the branch rules omit them. */
export const REVIEW_CHECKS = ["adversarial-review", "security-review"];

/** Reasons that won't clear by waiting: the ticket is flagged for Andy. */
const FLAGGED_REASONS: readonly GateReason[] = [
  "no_verification_output",
  "protected_path",
  "files_incomplete",
  "spike_outside_docs",
];

/** The one directory a spike's PR may change (AI-99). */
export const SPIKE_DIR = "docs/";

const MAX_CODEOWNERS_LINES = 1000;

function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  const close = glob.indexOf("}", open);
  if (open < 0 || close < 0) return [glob];
  const [before, after] = [glob.slice(0, open), glob.slice(close + 1)];
  return glob
    .slice(open + 1, close)
    .split(",")
    .map((alt) => `${before}${alt}${after}`);
}

/** `*` within a segment, `**` across them, `**\/` for any leading directories. Case-insensitive. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else {
        out += ".*";
      }
    } else if (c === "*") {
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "i");
}

/**
 * Globs for every pattern a CODEOWNERS file lists (the kept paths, ADR-0124), except a catch-all `*`,
 * which a repo seeded before AI-217 may still have and which would protect every file
 * (ADR-0063, §4.5). A pattern may name a file or a directory, so both are matched.
 */
export function codeownersGlobs(text: string): string[] {
  const globs: string[] = [];
  for (const raw of text.split(/\r?\n/).slice(0, MAX_CODEOWNERS_LINES)) {
    const pattern = raw.trim().split(/\s+/, 1)[0] ?? "";
    if (!pattern || pattern.startsWith("#") || pattern === "*") continue;
    const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
    const path = pattern.replace(/^\//, "").replace(/\/$/, "");
    const base = anchored ? path : `**/${path}`;
    globs.push(base, `${base}/**`);
  }
  return globs;
}

/**
 * Changed paths that are protected. A rename counts under both its names, so moving a file out
 * of a protected directory, or into one, can't hide it. Off Autopilot, or unknown, the longer list
 * applies (ADR-0296).
 */
export function protectedFiles(
  files: ChangedFile[],
  extraGlobs: string[],
  autopilot = false,
): string[] {
  const strict = autopilot ? [] : PROTECTED_UNLESS_AUTOPILOT_GLOBS;
  const patterns = [...PROTECTED_GLOBS, ...strict, ...TOOLING_GLOBS, ...extraGlobs]
    .flatMap(expandBraces)
    .map(globToRegExp);
  const paths = files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return [...new Set(paths.filter((p) => patterns.some((re) => re.test(p))))];
}

/**
 * Changed paths outside `docs/`, for a spike (AI-99). A rename counts under both names, so a
 * file moved out of `docs/` into product code is caught. Case-exact: GitHub paths are
 * case-sensitive, so `Docs/` is another directory.
 */
export function outsideDocs(files: ChangedFile[]): string[] {
  const paths = files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return [...new Set(paths.filter((p) => !p.startsWith(SPIKE_DIR)))];
}

export interface GateFacts {
  verification: Run["verification"];
  draft: boolean;
  intoDefaultBranch: boolean;
  files: Listing<ChangedFile>;
  /** From the base branch's CODEOWNERS, never the PR's own copy. */
  codeowners: string[];
  required: RequiredCheck[];
  checks: Listing<HeadCheck>;
  /** A sync run is queued or running for the PR (AI-72): its head is about to change. */
  syncPending?: boolean;
  /** The ticket's type: a spike may change only `docs/` (AI-99). */
  ticketType?: TicketType | null;
  /** The project's Autopilot is on: the shorter protected list applies (ADR-0296). */
  autopilot?: boolean;
}

export interface GateDecision {
  wouldAutoMerge: boolean;
  /** Empty exactly when `wouldAutoMerge`. */
  reasons: GateReason[];
  protectedFiles: string[];
  /** A spike's changed paths outside `docs/` (AI-99); empty for other types. */
  outsideDocs: string[];
  /** Whether Andy should be told now. */
  flag: boolean;
  /** A required non-review check has failed on this commit. */
  ciFailed: boolean;
  /** Review checks with a `failure` conclusion on this commit. */
  failedReviews: string[];
}

const hostPasses = (c: HeadCheck) =>
  c.status === "completed" && ["success", "neutral", "skipped"].includes(c.conclusion ?? "");

/** A review agent that errored reports `neutral` for Andy to decide (ADR-0025): not a pass. */
const reviewPasses = (c: HeadCheck) => c.status === "completed" && c.conclusion === "success";

/**
 * The checks part of the gate: every required check and both review checks passed on the head,
 * from the trusted reporter. Exported for MCP `merge_pr` (AI-220), which judges session PRs.
 */
export function assessChecks(required: RequiredCheck[], checks: Listing<HeadCheck>) {
  const reasons: GateReason[] = [];
  if (!checks.complete) reasons.push("checks_incomplete");
  if (required.length === 0) reasons.push("no_required_checks");
  // A review check must come from the reporter the branch rules trust; none known means no pass.
  const reporter = required.find((r) => r.sourceId !== null)?.sourceId ?? null;
  const wanted: RequiredCheck[] = [
    ...required.filter((r) => !REVIEW_CHECKS.includes(r.name)),
    ...REVIEW_CHECKS.map((name) => ({
      name,
      sourceId: required.find((r) => r.name === name)?.sourceId ?? reporter,
    })),
  ];
  let failing = false;
  let pending = false;
  let ciFailed = false;
  const failedReviews: string[] = [];
  for (const want of wanted) {
    const isReview = REVIEW_CHECKS.includes(want.name);
    const passes = isReview ? reviewPasses : hostPasses;
    // A check of the right name from another reporter doesn't count; it can't be trusted to run.
    const found = checks.items.filter(
      (c) =>
        c.name === want.name &&
        (isReview
          ? c.sourceId === want.sourceId && c.sourceId !== null
          : want.sourceId === null || c.sourceId === want.sourceId),
    );
    if (found.length === 0 || found.some((c) => c.status !== "completed")) {
      pending = true;
      continue;
    }
    if (found.every(passes)) continue;
    failing = true;
    if (!isReview) ciFailed = true;
    else if (found.some((c) => c.conclusion === "failure")) failedReviews.push(want.name);
  }
  if (failing) reasons.push("checks_failed");
  if (pending) reasons.push("checks_pending");
  return { reasons, ciFailed, failedReviews };
}

/**
 * What the gate says about a PR's current head. `verification` is the agent's own report, so it
 * is an advisory signal (a report with no output is a veto); CI and the reviews are the proof.
 * Missing information never counts as a pass.
 */
export function decideGate(facts: GateFacts): GateDecision {
  const reasons: GateReason[] = [];
  if (facts.verification.length === 0 || facts.verification.some((c) => !c.output.trim())) {
    reasons.push("no_verification_output");
  }
  const hits = protectedFiles(facts.files.items, facts.codeowners, facts.autopilot === true);
  if (hits.length > 0) reasons.push("protected_path");
  if (!facts.files.complete) reasons.push("files_incomplete");
  if (facts.draft) reasons.push("draft");
  if (!facts.intoDefaultBranch) reasons.push("not_default_branch");
  if (facts.syncPending) reasons.push("sync_pending");
  const stray = facts.ticketType === "spike" ? outsideDocs(facts.files.items) : [];
  if (stray.length > 0) reasons.push("spike_outside_docs");
  const checks = assessChecks(facts.required, facts.checks);
  reasons.push(...checks.reasons);
  return {
    wouldAutoMerge: reasons.length === 0,
    reasons,
    protectedFiles: hits.slice(0, 50).map((p) => p.slice(0, 300)),
    outsideDocs: stray.slice(0, 50).map((p) => p.slice(0, 300)),
    flag: reasons.some((r) => FLAGGED_REASONS.includes(r)),
    ciFailed: checks.ciFailed,
    failedReviews: checks.failedReviews,
  };
}
