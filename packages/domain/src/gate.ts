import type {
  ChangedFile,
  GateReason,
  HeadCheck,
  Listing,
  RequiredCheck,
  Run,
  ScanRefusal,
  TicketType,
} from "@andy/contracts";
import { accessHold, isAccessPath, type AccessVerdict } from "./gate-access";
import { globToRegExp } from "./gate-glob";
import type { GoModVerdict } from "./gate-go-mod";
import type { ManifestVerdict } from "./gate-manifest";
import type { WorkflowVerdict } from "./gate-workflow";
import { KEPT_UNLESS_AUTOPILOT_PATHS } from "./merge-paths";
import { judgedScans } from "./code-scanning";
import { missingReason, missingRequiredChecks } from "./missing-checks";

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
 * Paths that always go to Andy, whatever a repo's CODEOWNERS says or its Autopilot (ADR-0296,
 * narrowed by ADR-0329): files that judge or merge a PR, or hold a credential. CI and deploy, the
 * executor's sandbox and actions, the baseline engine that writes managed repos' workflows and
 * settings, scripts (workflows run them with deploy, merge or push credentials, or as checks),
 * the review procedures, infrastructure, agent rules and config, data rules, the code host, the
 * API's token and MCP sign-in files and settings tools, the public route index, project access and
 * the watchdog route, the gate, merge, queue and project
 * settings rules, auth, payment and migration code by their usual names, and package registry
 * config.
 */
export const PROTECTED_GLOBS = [
  // CI, deploy, infrastructure and the scripts that hold credentials, push or judge a PR.
  "**/.github/**",
  "**/CODEOWNERS",
  "**/infra/**",
  ".terraform-version",
  "platform/executor/**",
  "**/platform/actions/**",
  "platform/baseline/github/**",
  "platform/baseline/*.mjs",
  "platform/baseline/manifest.json",
  "scripts/**",
  "scripts/**/*review*",
  // The prompts that judge a PR.
  "platform/procedures/adversarial-review*",
  "platform/procedures/security-review*",
  "platform/procedures/threat-model.md",
  // Config that runs commands on Andy's machine, steers agents or picks the package registry.
  ".mcp.json",
  "**/.claude/**",
  "**/.vscode/**",
  "**/.devcontainer/**",
  "**/.husky/**",
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "docs/BUILD-PROMPT.md",
  "**/.npmrc",
  "**/.yarnrc*",
  "**/.pnpmfile.cjs",
  // Files that define what the required checks and installs run: every package's scripts and
  // pnpm settings, the workspace's install rules, every test config (the root one holds the coverage floors).
  // A package.json whose dependency lists alone change is cleared on Autopilot (gate-manifest.ts).
  "**/package.json",
  "**/pnpm-workspace.yaml",
  "**/vitest.config.*",
  // Git hooks and attributes run on Andy's machine once he pulls main.
  "**/lefthook.yml",
  "**/.lefthook.yml",
  "**/.gitattributes",
  // Data rules and the result schema the executor reads.
  "**/firestore.rules",
  "packages/store/src/index.ts",
  "packages/store/src/firestore.ts",
  "packages/contracts/src/entities/executor.ts",
  // The code host, the API's token and MCP sign-in files, the gate, merge and settings rules.
  "packages/github/**",
  "apps/api/src/github/token.ts",
  "apps/api/src/github/agent-token-sync.ts",
  "apps/api/src/mcp/endpoint.ts",
  "apps/api/src/mcp/index.ts",
  "apps/api/src/mcp/oauth.ts",
  "apps/api/src/mcp/tokens.ts",
  "apps/api/src/mcp/tools-merge.ts",
  // The MCP settings tools: they pass `onlyTighten`, the opt-in to the merge-mode rule (ADR-0124).
  "apps/api/src/mcp/tools-settings*",
  "apps/api/src/mcp/settings-catalog*",
  "packages/domain/src/gate*",
  "packages/domain/src/merge-*",
  // ADR-0659: the secrets check, which decides which runs get credentials.
  "packages/domain/src/run-gate.ts",
  "packages/domain/src/dispatch-caps*",
  "packages/domain/src/projects*",
  // Who can reach the API and which projects a caller may read (AI-1070): the public route index
  // (a new public route is added here), project access, and the watchdog routes, which check their
  // caller's OIDC token themselves (watchdog.ts mounts watchdog-follow-ups.ts).
  "apps/api/src/public-routes.ts",
  "apps/api/src/project-access.ts",
  "apps/api/src/watchdog.ts",
  "apps/api/src/watchdog-follow-ups.ts",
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
 * Test files under core script directories (ADR-0329): a test runs in CI like any other test and
 * no workflow or check runs it as a judge, so on Autopilot it does not hold a PR. Off Autopilot
 * they stay protected.
 */
export const AUTOPILOT_EXEMPT_GLOBS = [
  "scripts/**/*.test.{mjs,js,ts}",
  "platform/baseline/*.test.mjs",
];

/**
 * The core globs the test-file exemption may lift (ADR-0329). Every other core glob still holds a
 * test file, so a nested `.github`, CODEOWNERS or agent rule under `scripts/` stays protected, and
 * so do the tests of the scripts that judge a PR (any `*review*` name, at any depth).
 */
const EXEMPTABLE_CORE_GLOBS = ["scripts/**", "platform/baseline/*.mjs"];

/** The core glob a cleared package.json skips (AI-1372, ADR-0710). */
const MANIFEST_GLOB = "**/package.json";

/**
 * Paths that go to Andy only when the project's Autopilot is off (ADR-0296, ADR-0329): the rest of
 * the platform (evals, other procedures, the baseline's lists), decision and security docs,
 * contracts, the API's route wiring, public route modules and security headers, webhook, GitHub and
 * MCP code (the Autopilot tools included), the watchdog's retry rules, the dispatchers, the permission table, the context budget, and the tooling globs. On Autopilot these
 * merge on green checks and both review agents.
 */
export const PROTECTED_UNLESS_AUTOPILOT_GLOBS = [
  "platform/**",
  "docs/security/**",
  "docs/architecture/adr/**",
  "packages/contracts/**",
  "apps/api/src/github/**",
  "apps/api/src/app.ts",
  "apps/api/src/mcp/**",
  "packages/domain/src/*-dispatch*",
  "**/permission*",
  "**/permission*/**",
  "context-budget.json",
  // AI-1070: security headers, the watchdog's retry rules, and each public route module that
  // checks its own caller (listed in apps/api/src/public-routes.ts; the github/ ones are above).
  // Exact names, so neighbours like notify-digest.ts and test files stay out.
  "apps/api/src/security-headers.ts",
  "packages/domain/src/watchdog.ts",
  "packages/domain/src/runs/runner-wait.ts",
  "packages/domain/src/runs/watchdog.ts",
  "apps/api/src/budget-notification.ts",
  "apps/api/src/alert-tickets.ts",
  "apps/api/src/current-models.ts",
  "apps/api/src/deployments.ts",
  "apps/api/src/model-refresh.ts",
  "apps/api/src/notify.ts",
  "apps/api/src/preview-reports.ts",
  "apps/api/src/repeated-problems.ts",
  "apps/api/src/review-dispatch.ts",
  "apps/api/src/review-findings.ts",
  "apps/api/src/runs.ts",
  ...TOOLING_GLOBS,
];

/** Where the code host looks for CODEOWNERS. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/** The review agents' check runs: required on every PR, even if the branch rules omit them. */
export const REVIEW_CHECKS = ["adversarial-review", "security-review"];

/**
 * AI-1520: the app a review check must come from: the one the branch rules name for that check, else
 * the one they name for a CI check. Never the other review's, which may have another source. Null:
 * the rules name none, so no review check can pass.
 */
export const reviewSource = (required: readonly RequiredCheck[], name: string): string | null =>
  required.find((r) => r.name === name && r.sourceId !== null)?.sourceId ?? ciSource(required);

/** The app the branch rules name for the first CI check that has one; null when none does. */
export const ciSource = (required: readonly RequiredCheck[]): string | null =>
  required.find((r) => r.sourceId !== null && !REVIEW_CHECKS.includes(r.name))?.sourceId ?? null;

/** Reasons that won't clear by waiting: the ticket is flagged for Andy. */
export const FLAGGED_REASONS: readonly GateReason[] = [
  "no_verification_output",
  "protected_path",
  "files_incomplete",
  "spike_outside_docs",
];

/** The one directory a spike's PR may change (AI-99). */
export const SPIKE_DIR = "docs/";

const MAX_CODEOWNERS_LINES = 1000;

/** `{a,b}` alternatives, one level (the gate's own globs use them; CODEOWNERS may too). */
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  const close = glob.indexOf("}", open);
  if (open < 0 || close < 0) return [glob];
  const [before, after] = [glob.slice(0, open), glob.slice(close + 1)];
  return glob
    .slice(open + 1, close)
    .split(",")
    .map((alt) => `${before}${alt}${after}`);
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
 * applies (ADR-0296). CODEOWNERS globs (`extraGlobs`) apply at every level; the test-file exemption
 * (ADR-0329) only lifts core matches, never a CODEOWNERS one. `cleared`: package.json files whose
 * change needs no hold (AI-1372); on Autopilot they skip the package.json glob, and only it.
 * `accessCleared` (AI-1506, ADR-0748): the security review says nobody gets more access, so on
 * Autopilot a file that grants access skips the core list; package.json, tests' rules and CODEOWNERS
 * still apply to it.
 */
export function protectedFiles(
  files: ChangedFile[],
  extraGlobs: string[],
  autopilot = false,
  cleared: readonly string[] = [],
  accessCleared = false,
): string[] {
  const compile = (globs: string[]) => globs.flatMap(expandBraces).map(globToRegExp);
  const exemptable = compile(EXEMPTABLE_CORE_GLOBS);
  const manifest = compile([MANIFEST_GLOB]);
  const held = compile([
    ...PROTECTED_GLOBS.filter((g) => !EXEMPTABLE_CORE_GLOBS.includes(g) && g !== MANIFEST_GLOB),
    ...(autopilot ? [] : PROTECTED_UNLESS_AUTOPILOT_GLOBS),
  ]);
  const extra = compile(extraGlobs);
  const exempt = autopilot ? compile(AUTOPILOT_EXEMPT_GLOBS) : [];
  const free = (p: string) => autopilot && accessCleared && isAccessPath(p);
  const hit = (p: string) =>
    extra.some((re) => re.test(p)) ||
    (!free(p) && held.some((re) => re.test(p))) ||
    (manifest.some((re) => re.test(p)) && !(autopilot && cleared.includes(p))) ||
    (!free(p) && exemptable.some((re) => re.test(p)) && !exempt.some((re) => re.test(p)));
  const paths = files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return [...new Set(paths.filter(hit))];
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

const NO_MANIFESTS: ManifestVerdict = { cleared: [], notes: [] };
const NO_GO_MODS: GoModVerdict = { held: [], notes: [] };
const NO_WORKFLOWS: WorkflowVerdict = { cleared: [], notes: [] };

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
  /** What `judgeManifests` said of the changed package.json files (AI-1372); absent: all hold. */
  manifests?: ManifestVerdict | undefined;
  /** What `judgeGoMods` said of the changed go.mod and go.work files (AI-1475), in every mode. */
  goMods?: GoModVerdict | undefined;
  /** What `judgeWorkflows` said of the changed workflows (AI-1434), on Autopilot; absent: all hold. */
  workflows?: WorkflowVerdict | undefined;
  /**
   * What `judgeAccess` said of the changed files that grant access (AI-1506), in every mode;
   * absent: they hold.
   */
  access?: AccessVerdict | undefined;
  /** When the facts were read: a required check silent long enough is missing (AI-994). */
  now?: Date | undefined;
  /** The build run's review deferral (AI-982, ADR-0481), if any: see `afterDeferral`. */
  deferral?: HeadDeferral | null | undefined;
  /** AI-1484: the build run's last merge refused over code scanning alerts: see `judgedScans`. */
  scanRefusal?: ScanRefusal | null | undefined;
  /** The head the checks were read on; a deferral or refusal counts only for this head. */
  headSha?: string | undefined;
}

export interface GateDecision {
  wouldAutoMerge: boolean;
  /** Empty exactly when `wouldAutoMerge`. */
  reasons: GateReason[];
  protectedFiles: string[];
  /**
   * Why each package.json (AI-1372, on Autopilot only), go.mod (AI-1475) or workflow (AI-1434,
   * on Autopilot only) among `protectedFiles` holds the PR.
   */
  manifestNotes: string[];
  /** A spike's changed paths outside `docs/` (AI-99); empty for other types. */
  outsideDocs: string[];
  /** Whether Andy should be told now. */
  flag: boolean;
  /** A required non-review check has failed on this commit. */
  ciFailed: boolean;
  /** Review checks with a `failure` conclusion on this commit. */
  failedReviews: string[];
  /** Required CI checks that never reported on this commit (AI-994). */
  missingChecks: string[];
}

const hostPasses = (c: HeadCheck) =>
  c.status === "completed" && ["success", "neutral", "skipped"].includes(c.conclusion ?? "");

/** A review agent that errored reports `neutral` for Andy to decide (ADR-0025): not a pass. */
const reviewPasses = (c: HeadCheck) => c.status === "completed" && c.conclusion === "success";

/**
 * AI-1090: the runs of one CI check that the gate judges. A PR description edit starts a new
 * check suite, so an older failed run of the same name stays on the head after a newer one
 * passed. When every run has the host's id (given in creation order) and one known reporter, only
 * the newest counts; otherwise all of them do, so a run that can't be placed, or another
 * reporter's run of the same name, can't hide a failure. Review checks
 * never use this: a re-run review agent can't clear a failed review (only a recorded move of
 * its findings to follow-up tickets can: `afterDeferral`).
 */
export function newestRuns(found: HeadCheck[]): HeadCheck[] {
  const source = found[0]?.sourceId ?? null;
  if (found.length < 2 || source === null) return found;
  if (found.some((c) => !c.id || c.sourceId !== source)) return found;
  return [found.reduce((a, b) => ((b.id ?? 0) > (a.id ?? 0) ? b : a))];
}

/** A head's review deferral that `assessChecks` honours: its head, when the move happened. */
export interface HeadDeferral {
  headSha: string;
  at: string;
  tickets: readonly string[];
}

/**
 * AI-1235: the adversarial review runs the gate judges once the platform moved this head's
 * findings to follow-up tickets (AI-982, ADR-0481). Only runs that completed after the move
 * count, so the run that failed before it stops holding the PR, and any failure after it still
 * blocks. Every run counts (today's rule) unless the deferral names this head, filed at least one
 * ticket and has a readable time. A run with no readable completion time still counts, so a run
 * that can't be placed can't hide a failure. No run after the move: the review is pending.
 */
export function afterDeferral(
  found: HeadCheck[],
  deferral: HeadDeferral | null | undefined,
  headSha: string | undefined,
): HeadCheck[] {
  if (!deferral || !headSha || deferral.headSha !== headSha || deferral.tickets.length === 0) {
    return found;
  }
  const at = Date.parse(deferral.at);
  if (Number.isNaN(at)) return found;
  return found.filter((c) => {
    const done = Date.parse(c.completedAt ?? "");
    return Number.isNaN(done) || done > at;
  });
}

/**
 * AI-1436: a review check's runs without the skipped ones, which never looked at the code (a
 * label the job ignores still starts the workflow). When every run is skipped they all stay, and
 * none passes a review.
 */
function withoutSkipped(found: HeadCheck[]): HeadCheck[] {
  const ran = found.filter((c) => c.conclusion !== "skipped");
  return ran.length > 0 ? ran : found;
}

/** What the build run records about a head that changes how its checks are read. */
export interface HeadMarks {
  headSha: string | undefined;
  deferral?: HeadDeferral | null | undefined;
  /** AI-1484: a merge refused over code scanning alerts. */
  refusal?: ScanRefusal | null | undefined;
}

/** The runs of one wanted check that count: CI's newest (AI-1090), every review run that ran. */
function judgedRuns(name: string, runs: HeadCheck[], marks?: HeadMarks): HeadCheck[] {
  if (!REVIEW_CHECKS.includes(name)) return newestRuns(runs);
  const ran = withoutSkipped(runs);
  // AI-1235: only the adversarial review's findings move to follow-up tickets (ADR-0481).
  if (name !== "adversarial-review" || !marks) return ran;
  return afterDeferral(ran, marks.deferral, marks.headSha);
}

/**
 * The checks part of the gate: every required check and both review checks passed on the head,
 * from the trusted reporter. Exported for MCP `merge_pr` (AI-220), which judges session PRs.
 * Given `now`, a required CI check that never reported while the rest finished is
 * `required_check_missing` rather than pending (AI-994); it still blocks the merge. A code
 * scanning tool the rules name counts only once its run is on the head (AI-1124), and its passed
 * run fails when its alerts block the merge (AI-1484).
 */
export function assessChecks(
  listed: RequiredCheck[],
  checks: Listing<HeadCheck>,
  now?: Date,
  marks?: HeadMarks,
) {
  const reasons: GateReason[] = [];
  const { required, checks: items } = judgedScans(listed, checks.items, marks);
  if (!checks.complete) reasons.push("checks_incomplete");
  if (required.length === 0) reasons.push("no_required_checks");
  const ci = required.filter((r) => !REVIEW_CHECKS.includes(r.name));
  // AI-994: a CI check silent long after the rest finished is missing, not pending.
  const missingChecks = missingRequiredChecks(ci, checks, now);
  const wanted: RequiredCheck[] = [
    ...ci.filter((r) => !missingChecks.includes(r.name)),
    // A review check must come from the reporter the branch rules trust; none known means no pass.
    ...REVIEW_CHECKS.map((name) => ({ name, sourceId: reviewSource(required, name) })),
  ];
  let failing = false;
  let pending = false;
  let ciFailed = false;
  const failedReviews: string[] = [];
  for (const want of wanted) {
    const isReview = REVIEW_CHECKS.includes(want.name);
    const passes = isReview ? reviewPasses : hostPasses;
    // A check of the right name from another reporter doesn't count; it can't be trusted to run.
    const runs = items.filter(
      (c) =>
        c.name === want.name &&
        (isReview
          ? c.sourceId === want.sourceId && c.sourceId !== null
          : want.sourceId === null || c.sourceId === want.sourceId),
    );
    const found = judgedRuns(want.name, runs, marks);
    // AI-1520: a pass for being a draft says nothing once the PR is ready; its review is coming.
    const waits = (c: HeadCheck) => c.status !== "completed" || (isReview && c.reason === "draft");
    if (found.length === 0 || found.some(waits)) {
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
  reasons.push(...missingReason(missingChecks));
  return { reasons, ciFailed, failedReviews, missingChecks };
}

/**
 * ADR-0659: CODEOWNERS lists `KEPT_UNLESS_AUTOPILOT_PATHS` too (so sync agents can't edit them,
 * and fix agents only a file the PR already changes), but on Autopilot those lines hold no PR:
 * drop the globs `codeownersGlobs` made from them.
 * Any other line, a managed repo's own included, still holds.
 */
export function withoutAutopilotKept(codeowners: readonly string[]): string[] {
  const skip = new Set(KEPT_UNLESS_AUTOPILOT_PATHS.flatMap((p) => [p, `${p}/**`]));
  return codeowners.filter((g) => !skip.has(g));
}

/**
 * What the gate says about a PR's current head. `verification` is the agent's own report, so it
 * is an advisory signal (no checks, no output from any of them, or a silent failed check is a
 * veto); CI and the reviews are the proof. Missing information never counts as a pass.
 */
export function decideGate(facts: GateFacts): GateDecision {
  const reasons: GateReason[] = [];
  // AI-1479: a passing `go vet` or `gofmt -l` prints nothing. `every` also covers no checks.
  const silent = (c: GateFacts["verification"][number]) => !c.output.trim();
  if (facts.verification.every(silent) || facts.verification.some((c) => !c.passed && silent(c))) {
    reasons.push("no_verification_output");
  }
  const autopilot = facts.autopilot === true;
  const owners = autopilot ? withoutAutopilotKept(facts.codeowners) : facts.codeowners;
  const { goMods = NO_GO_MODS, manifests = NO_MANIFESTS, workflows = NO_WORKFLOWS } = facts;
  // AI-1434 (ADR-0745): a cleared workflow holds under no list, CODEOWNERS' `.github/` line included.
  const judged = autopilot
    ? facts.files.items.filter((f) => !workflows.cleared.includes(f.path))
    : facts.files.items;
  const access = accessHold(facts.files.items, facts.access);
  const listed = protectedFiles(
    judged,
    owners,
    autopilot,
    manifests.cleared,
    access.held.length === 0,
  );
  const hits = [...new Set([...access.held, ...listed, ...goMods.held])];
  if (hits.length > 0) reasons.push("protected_path");
  if (!facts.files.complete) reasons.push("files_incomplete");
  if (facts.draft) reasons.push("draft");
  if (!facts.intoDefaultBranch) reasons.push("not_default_branch");
  if (facts.syncPending) reasons.push("sync_pending");
  const stray = facts.ticketType === "spike" ? outsideDocs(facts.files.items) : [];
  if (stray.length > 0) reasons.push("spike_outside_docs");
  const checks = assessChecks(facts.required, facts.checks, facts.now, {
    deferral: facts.deferral,
    refusal: facts.scanRefusal,
    headSha: facts.headSha,
  });
  reasons.push(...checks.reasons);
  return {
    wouldAutoMerge: reasons.length === 0,
    reasons,
    protectedFiles: hits.slice(0, 50).map((p) => p.slice(0, 300)),
    manifestNotes: [
      // First: what Andy is asked to judge. The others say which file holds the PR.
      ...access.why.map((why) => `Why you: ${why}`),
      ...manifests.notes,
      ...goMods.notes,
      ...workflows.notes,
    ],
    outsideDocs: stray.slice(0, 50).map((p) => p.slice(0, 300)),
    flag: reasons.some((r) => FLAGGED_REASONS.includes(r)),
    ciFailed: checks.ciFailed,
    failedReviews: checks.failedReviews,
    missingChecks: checks.missingChecks,
  };
}
