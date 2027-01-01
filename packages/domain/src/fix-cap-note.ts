import {
  MAX_FIX_RUNS_PER_PR,
  MAX_REVIEW_FIX_RUNS_PER_PR,
  NEEDS_YOU_NOTE_MAX,
  type BlockerKind,
  type Run,
} from "@andy/contracts";
import { wasDispatched } from "./dispatch-caps";
import { FRESH_BUILD_SPENT } from "./fresh-build-marks";
import { REVIEW_CHECKS } from "./gate";
import { freePlatformStop } from "./platform-stops";

/**
 * The `fix_cap` note when a PR's fix tasks run out (AI-996): the failing checks, what each fix
 * task tried (its summary, oldest first) and one proposed course, chosen by a fixed rule from the
 * fix tasks' outcomes, reasons and reported blockers. The note fits `NEEDS_YOU_NOTE_MAX`: the fix
 * task summaries are cut first, then the open findings; the check names, the tickets waiting on the
 * PR's files (AI-1391) and the course stay whole.
 */

/** The proposed course on a fix-cap flag. */
export type FixCapCourse = "platform_fix" | "change_criteria" | "split" | "andy_step";

/** Blocker kinds that are the sandbox's or the platform's fault, not the ticket's. */
const PLATFORM_KINDS = new Set<BlockerKind>([
  "sandbox_network",
  "sandbox_path",
  "missing_tool",
  "missing_credential",
]);

/** Characters each fix task summary keeps at least; past that, the open findings are cut. */
const SUMMARY_MIN = 40;

/** Characters of a blocker's detail the platform course quotes. */
const BLOCKER_DETAIL_MAX = 100;

export interface FixCapNoteInput {
  number: number;
  /** Failing check names, CI first, then failed reviews with findings. */
  names: readonly string[];
  /** AI-1391: " 3 tickets wait on its files: …." or empty; never cut. */
  behind: string;
  /** " Open findings: …." or empty. */
  findings: string;
  /**
   * Every fix task of the PR, any order: a platform blocker in any of them decides the course;
   * those of the cap reached (review-only or CI) are listed.
   */
  fixes: readonly Run[];
  /** Only review checks fail (the review-findings cap was reached). */
  reviewOnly: boolean;
  /** The ticket already had its one fresh build: the note gets `FRESH_BUILD_SPENT` in front. */
  spent: boolean;
}

/** A fix run started for review findings alone (none of its checks is a CI check). */
export function isReviewFix(run: Run): boolean {
  const names = run.fixRun?.checks ?? [];
  return names.length > 0 && names.every((n) => REVIEW_CHECKS.includes(n));
}

/**
 * Whether `fix` is the PR's first fix task that was retried after main fixed its tests (`fixes`
 * newest first). It isn't counted, which leaves room for that retry: one uncounted per PR, so a PR
 * gets at most `MAX_FIX_RUNS_PER_PR` + 1 CI fix tasks (AI-1547, ADR-0780).
 */
export function freeMainRetry(fix: Run, fixes: readonly Run[]): boolean {
  return fixes.findLast((f) => f.fixRun?.mainRetryAt)?.id === fix.id;
}

/**
 * How many of the PR's fix tasks (`fixes`, newest first) count against its cap, and the cap: CI
 * fixes and review-only fixes have their own. A head's first platform stop did no work on the PR,
 * so it uses none (AI-1394); nor does the PR's first one retried after main fixed its tests
 * (`freeMainRetry`).
 */
export function fixCapUse(
  fixes: readonly Run[],
  reviewOnly: boolean,
): { used: number; cap: number } {
  return {
    used: fixes.filter(
      (f) =>
        !freePlatformStop(f, fixes) && !freeMainRetry(f, fixes) && isReviewFix(f) === reviewOnly,
    ).length,
    cap: reviewOnly ? MAX_REVIEW_FIX_RUNS_PER_PR : MAX_FIX_RUNS_PER_PR,
  };
}

/** The first sandbox or platform blocker any fix task reported, as one line; null when none. */
export function platformBlocker(runs: readonly Run[]): string | null {
  for (const run of oldestFirst(runs)) {
    const blocker = run.blockers.find((b) => PLATFORM_KINDS.has(b.kind));
    if (blocker) return blocker.detail;
    if (run.failure?.platform || run.failure?.cause === "sandbox_blocked") {
      return run.failure.blocker?.detail ?? run.failure.evidence;
    }
  }
  return null;
}

/**
 * The course, by a fixed rule, first match: a sandbox or platform blocker in any fix task files
 * a platform fix; review findings alone left open change the acceptance criteria; every counted
 * fix task pushed a fix and the checks still fail, so the change is too big: split the ticket;
 * else (a task couldn't fix, failed or left no outcome) a step for Andy.
 */
export function fixCapCourse(
  counted: readonly Run[],
  all: readonly Run[],
  reviewOnly: boolean,
): FixCapCourse {
  if (platformBlocker(all) !== null) return "platform_fix";
  if (reviewOnly) return "change_criteria";
  if (counted.length > 0 && counted.every((r) => r.fixRun?.outcome === "fixed")) return "split";
  return "andy_step";
}

/**
 * The note's text, with how many fix tasks ran, uncounted ones too (lower case first; `flagFixCap`
 * adds `FRESH_BUILD_SPENT` when spent).
 */
export function fixCapNote(input: FixCapNoteInput): string {
  const { number, names, fixes: all, reviewOnly, spent } = input;
  const counted = all.filter((f) => isReviewFix(f) === reviewOnly);
  const course = courseWords(fixCapCourse(counted, all, reviewOnly), all, spent);
  const head = `checks still fail on PR #${number} after ${counted.length} fix tasks (${names.join(", ")}).${input.behind}`;
  const tail = ` No more fix tasks start for this PR. Proposed course: ${course}`;
  // flagFixCap puts the spent words and a space in front; systemReasonOf cuts past the max.
  const max = NEEDS_YOU_NOTE_MAX - (spent ? FRESH_BUILD_SPENT.length + 1 : 0);
  const tasks = oldestFirst(counted);
  const label = " Fix tasks, oldest first:";
  const marks = tasks.map((_, i) => ` (${i + 1}) `);
  const fixed = head.length + tail.length + label.length + marks.join("").length + 1;
  const missing = "left no summary";
  const texts = tasks.map((r) => summaryOf(r));
  const absent = texts.reduce((n, t) => n + (t === null ? missing.length : 0), 0);
  // Summaries get what is left after the fixed parts and the open findings, at least
  // `SUMMARY_MIN` characters each; past that, the open findings are cut too.
  const present = texts.filter((t): t is string => t !== null);
  const room = max - fixed - absent - input.findings.length;
  const cut = fitAll(present, Math.max(room, present.length * SUMMARY_MIN));
  let k = 0;
  const shown = texts.map((t) => (t === null ? missing : (cut[k++] ?? "")));
  const attempts =
    tasks.length > 0 ? `${label}${shown.map((s, i) => `${marks[i]}${s}`).join("")}.` : "";
  const findingsRoom = max - head.length - tail.length - attempts.length;
  const findings = clip(input.findings, Math.max(findingsRoom, 0));
  return `${head}${findings}${attempts}${tail}`;
}

function courseWords(course: FixCapCourse, all: readonly Run[], spent: boolean): string {
  switch (course) {
    case "platform_fix":
      return `file a platform fix ticket; a fix task was blocked by the sandbox or platform (${clip(oneLine(platformBlocker(all) ?? ""), BLOCKER_DETAIL_MAX)}).`;
    case "change_criteria":
      return "change the ticket's acceptance criteria to settle the open findings, then rerun the review.";
    case "split":
      return "split the ticket; each fix task pushed a fix and the checks failed again, so the change is likely too big for one PR.";
    case "andy_step":
      return spent
        ? "fix the branch by hand or close the PR."
        : "close the PR and build fresh from main, or fix the branch by hand.";
  }
}

/** Oldest first, by when each was created (a missing time compares NaN: `|| 0` keeps it in place). */
function oldestFirst(runs: readonly Run[]): Run[] {
  return [...runs].sort(
    (a, b) => Date.parse(a.createdAt ?? "") - Date.parse(b.createdAt ?? "") || 0,
  );
}

/** A fix task's summary as one line without a closing period; null when it left none. */
function summaryOf(run: Run): string | null {
  const line = oneLine(run.summary ?? "").replace(/[.\s]+$/, "");
  return line === "" ? null : line;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** `text` cut to `max` characters with a marked end. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return max === 1 ? "…" : "";
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Cuts `items` to `budget` characters in all, the longest cut first, each at least one. */
function fitAll(items: readonly string[], budget: number): string[] {
  const out: string[] = [];
  let left = budget;
  const order = items.map((text, i) => ({ text, i })).sort((a, b) => a.text.length - b.text.length);
  order.forEach(({ text, i }, done) => {
    const share = Math.max(1, Math.floor(left / (order.length - done)));
    const cut = clip(text, share);
    out[i] = cut;
    left -= cut.length;
  });
  return out;
}

/**
 * Fix runs of the PR that reached the executor: by the build run that opened it, or, for a
 * session's PR (`buildRunId` null, AI-1226), by the PR's URL among runs with no build run.
 */
export function fixRunsOf(
  runs: readonly Run[],
  buildRunId: string | null,
  pullRequest: string | null = null,
): Run[] {
  return runs.filter(
    (r) =>
      r.step === "fix" &&
      r.fixRun?.buildRunId === buildRunId &&
      (buildRunId !== null || r.fixRun.pullRequest === pullRequest) &&
      wasDispatched(r),
  );
}
