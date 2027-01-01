import type {
  ChangedFile,
  Listing,
  MergeMode,
  MergeWaitReason,
  ReviewFinding,
} from "@andy/contracts";
import { accessHold, type AccessVerdict } from "./gate-access";
import { globToRegExp } from "./gate-glob";
import {
  DOCS_ONLY_HIGH_RISK_PATHS,
  HIGH_RISK_PATHS,
  KEPT_PATHS,
  KEPT_UNLESS_AUTOPILOT_PATHS,
  NPM_CLASS_HIGH_RISK_PATHS,
} from "./merge-paths";

/**
 * The merge verdict (ADR-0124, AI-215): whether a PR merges without Andy under its project's
 * mode. One pure function over facts the code host reports: the gate's decision on the head,
 * changed paths, labels, whether the head contains the latest default branch, the review
 * findings recorded for the head, and the default branch's own required checks (AI-382: a red
 * main holds every merge into it, except a PR that fixes it, AI-596). Never PR text: titles, descriptions and comments aren't inputs,
 * and changed paths are only matched against `merge-paths.ts`. A fact that couldn't be read is a
 * reason to wait (fail closed).
 */

/** Labels by which Andy accepts a review finding instead of a fix: his merge, never the gate's. */
export const ACCEPTED_LABELS: readonly string[] = [
  "review-accepted",
  "security-accepted",
  // AI-823: lets a PR past the ratchet and the changed-line coverage gate.
  "ratchet-accepted",
];

/**
 * Reasons that leave an otherwise clean PR for Andy (ADR-0124): his merge, not a wait or a fix.
 * The web app's Merge button waives exactly these (AI-388, ADR-0157).
 */
export const ANDYS_MERGE_REASONS: readonly MergeWaitReason[] = [
  "mode_not_set",
  "mode_manual",
  "mode_epic",
  "kept_path",
  "high_risk_path",
  "accepted_label",
  "bot_merge_class",
];

/** Findings that keep a PR from being clean (ADR-0124 "Clean"). */
export const OPEN_FINDING_SEVERITIES: readonly ReviewFinding["severity"][] = [
  "blocker",
  "should-fix",
  "critical",
  "high",
];

/** The default branch's required checks on its head (AI-382, `mainChecksOf`). */
export interface MainChecks {
  state: "passed" | "running" | "failed";
  /** The required checks that failed; empty unless `failed`. */
  failing: string[];
}

export interface MergeFacts {
  /** The gate's decision on the head: every check and both reviews passed, no veto, not draft. */
  gateClean: boolean;
  files: Listing<ChangedFile>;
  /** The PR's labels; null when they couldn't be read. */
  labels: string[] | null;
  /**
   * AI-1520 (ADR-0784): a required review check passes on this head only by the owner's label,
   * which can be on another PR with the same commit. Held as if the label were on this PR.
   */
  acceptedHead: boolean;
  /**
   * The head contains the default branch's latest commit; null when it couldn't be checked. Not a
   * merge rule (AI-607, ADR-0222): it only lets a PR that fixes a red main through the hold.
   */
  upToDate: boolean | null;
  /**
   * AI-607 (ADR-0222): GitHub reports a conflict with the default branch. Only `true` waits (the
   * queue syncs it); null (not computed yet) doesn't: a merge GitHub refuses is handled as one.
   */
  conflicts: boolean | null;
  /**
   * Open findings on this head: from a findings source (`openFindingsOn`), else 0, since the
   * review checks in `gateClean` fail on every open finding (ADR-0134). Null: a source's read
   * failed.
   */
  openFindings: number | null;
  /** The ticket is in Ready for review (the gate's existing rule). */
  readyForReview: boolean;
  /**
   * The default branch's own checks on its tip (AI-382, ADR-0154): `failed` holds every merge
   * into it; running counts as not red. Null: couldn't be read (wait).
   */
  mainChecks: MainChecks | null;
  /**
   * AI-596 (ADR-0219): every check failing on main (`mainChecks.failing`) has passed on this
   * head (`headPassesChecks`). With `upToDate`, it waives `main_red`: the head contains main's red
   * tip and the tree that would land passes what is red. Null: couldn't be told (no waiver).
   */
  headPassesMainRed: boolean | null;
  /**
   * AI-992 (ADR-0485): a PR no ticket names, judged through its owner ticket, is outside what
   * merges on its own (`unownedMergeMiss`). Absent for every other PR.
   */
  outsideBotClass?: boolean;
  /**
   * ADR-0561 (AI-1159): the merge code read this PR as Dependabot's own, in the npm class
   * (`unownedMergeMiss` passed for a Dependabot PR). In `low-risk` mode its package.json and
   * lockfile changes aren't high risk. ADR-0706 (AI-1435): so are the App's packages PR's, once
   * `packagesMergeMiss` passed. Absent or false for every other PR.
   */
  npmClass?: boolean;
  /**
   * ADR-0659: the project's Autopilot is on, so only the short kept list holds the PR
   * (`keptFiles`). Absent or false: the longer list, as before.
   */
  autopilot?: boolean;
  /**
   * AI-1434 (ADR-0745): changed workflows that add no access and that both reviews started from
   * the default branch passed (`judgeWorkflows`). On Autopilot they hold no PR; off it they do.
   */
  clearedWorkflows?: readonly string[] | undefined;
  /**
   * AI-1506 (ADR-0748): what the security review said about who gets more access (`judgeAccess`),
   * for a PR that changes `ACCESS_PATHS`. In every mode those files hold the PR unless it is
   * cleared; absent: they hold.
   */
  access?: AccessVerdict | undefined;
}

export interface MergeVerdict {
  verdict: "merge" | "wait";
  /** Empty exactly when `verdict` is `merge`. */
  reasons: MergeWaitReason[];
  /** Changed paths on the kept list, capped. */
  keptFiles: string[];
  /** Why the PR is Andy's, in a sentence he can act on (AI-1506); empty when only the path says. */
  keptWhy: string[];
  /** Changed paths on the high-risk list, capped; checked in `low-risk` mode only. */
  highRiskFiles: string[];
  /** The default branch's failing required checks when main is red, capped; else empty. */
  mainRedChecks: string[];
  /**
   * AI-596 (ADR-0219): main is red but this PR fixes it (contains main's tip, passes every red
   * check), so `main_red` was waived. Other PRs stay held.
   */
  fixesMainRed: boolean;
}

const toRegExps = (globs: readonly string[]) => globs.map(globToRegExp);
const KEPT = toRegExps(KEPT_PATHS);
const KEPT_UNLESS_AUTOPILOT = toRegExps(KEPT_UNLESS_AUTOPILOT_PATHS);
const HIGH_RISK = toRegExps(HIGH_RISK_PATHS);
const DOCS_ONLY_HIGH_RISK = toRegExps(DOCS_ONLY_HIGH_RISK_PATHS);
const NPM_CLASS_HIGH_RISK = toRegExps(NPM_CLASS_HIGH_RISK_PATHS);

/** A rename counts under both names, so moving a file in or out of a listed place can't hide it. */
const pathsOf = (files: readonly ChangedFile[]) =>
  files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));

const matching = (paths: string[], patterns: RegExp[]) => [
  ...new Set(paths.filter((p) => patterns.some((re) => re.test(p)))),
];

const cap = (paths: string[]) => paths.slice(0, 50).map((p) => p.slice(0, 300));

/**
 * Changed paths on the kept list (ADR-0124 kept kinds). Off Autopilot, or unknown, the longer
 * list (ADR-0659).
 */
export function keptFiles(files: readonly ChangedFile[], autopilot = false): string[] {
  return matching(pathsOf(files), autopilot ? KEPT : [...KEPT, ...KEPT_UNLESS_AUTOPILOT]);
}

/** Changed paths on the high-risk list (ADR-0092), with the docs-only rows for docs-only PRs. */
export function highRiskFiles(files: readonly ChangedFile[], npmClass = false): string[] {
  const paths = pathsOf(files);
  const docsOnly = paths.length > 0 && paths.every((p) => p.startsWith("docs/"));
  const risky = matching(paths, docsOnly ? [...HIGH_RISK, ...DOCS_ONLY_HIGH_RISK] : HIGH_RISK);
  // ADR-0561: a Dependabot npm-class PR's manifests and lockfiles aren't held; any other path is.
  return npmClass ? risky.filter((p) => !NPM_CLASS_HIGH_RISK.some((re) => re.test(p))) : risky;
}

/**
 * Open findings (`OPEN_FINDING_SEVERITIES`) recorded for exactly this repo, PR and head, platform
 * findings left out (AI-684). With
 * `deferred` (AI-982, ADR-0481: the platform filed this head's leftover adversarial findings as
 * follow-up tickets), the adversarial review's should-fix findings don't count.
 */
export function openFindingsOn(
  findings: readonly Pick<
    ReviewFinding,
    "repo" | "pullNumber" | "headSha" | "severity" | "reviewer" | "platform"
  >[],
  pr: { repo: string; number: number; headSha: string },
  deferred = false,
): number {
  return findings.filter(
    (f) =>
      f.repo === pr.repo &&
      f.pullNumber === pr.number &&
      f.headSha === pr.headSha &&
      OPEN_FINDING_SEVERITIES.includes(f.severity) &&
      // AI-684 (ADR-0562): a platform finding is project AI's to fix, never this PR's.
      f.platform !== true &&
      !(deferred && f.reviewer === "adversarial" && f.severity === "should-fix"),
  ).length;
}

/**
 * `merge` only when the mode allows it and every fact is known and clean; otherwise `wait` with
 * every reason. A null mode is a project with no mode saved: nothing merges (ADR-0134).
 */
export function mergeVerdict(
  facts: MergeFacts,
  mode: MergeMode | null,
  /**
   * AI-388 (ADR-0157): Andy's own ask from the web app. It waives exactly
   * `ANDYS_MERGE_REASONS` (the mode, kept and high-risk paths, his accepted label); every check,
   * review, finding, unknown fact and a red main still hold the PR.
   */
  options: { ownerApproval?: boolean } = {},
): MergeVerdict {
  const reasons: MergeWaitReason[] = [];
  if (mode === null) reasons.push("mode_not_set");
  else if (mode === "manual") reasons.push("mode_manual");

  if (!facts.gateClean) reasons.push("gate_not_clean");
  if (!facts.readyForReview) reasons.push("not_ready_for_review");
  if (!facts.files.complete) reasons.push("files_incomplete");
  const autopilot = facts.autopilot === true;
  const cleared = autopilot ? (facts.clearedWorkflows ?? []) : [];
  const access = accessHold(facts.files.items, facts.access);
  const listed = keptFiles(facts.files.items, autopilot).filter((p) => !cleared.includes(p));
  const kept = [...new Set([...access.held, ...listed])];
  if (kept.length > 0) reasons.push("kept_path");
  const risky =
    mode === "low-risk" ? highRiskFiles(facts.files.items, facts.npmClass === true) : [];
  if (risky.length > 0) reasons.push("high_risk_path");
  if (facts.outsideBotClass === true) reasons.push("bot_merge_class");

  if (facts.labels === null) reasons.push("labels_unknown");
  if (facts.acceptedHead || facts.labels?.some((l) => ACCEPTED_LABELS.includes(l))) {
    reasons.push("accepted_label");
  }
  // AI-607 (ADR-0222): a PR behind main merges as is; only a conflict needs a sync.
  if (facts.conflicts === true) reasons.push("conflicts_with_default_branch");
  if (facts.openFindings === null) reasons.push("review_findings_unknown");
  else if (facts.openFindings > 0) reasons.push("open_review_findings");
  const mainRed = facts.mainChecks?.state === "failed";
  // AI-596 (ADR-0219): a head that contains main's red tip and passes every red check fixes main.
  const fixesMainRed = mainRed && facts.upToDate === true && facts.headPassesMainRed === true;
  if (facts.mainChecks === null) reasons.push("main_checks_unknown");
  else if (mainRed && !fixesMainRed) reasons.push("main_red");

  const left = options.ownerApproval
    ? reasons.filter((r) => !ANDYS_MERGE_REASONS.includes(r))
    : reasons;
  return {
    verdict: left.length === 0 ? "merge" : "wait",
    reasons: left,
    keptFiles: cap(kept),
    keptWhy: access.why,
    highRiskFiles: cap(risky),
    mainRedChecks:
      facts.mainChecks?.state === "failed"
        ? facts.mainChecks.failing.slice(0, 20).map((c) => c.slice(0, 256))
        : [],
    fixesMainRed,
  };
}
