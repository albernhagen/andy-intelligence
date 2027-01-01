import {
  FIX_LIMITS,
  NEEDS_YOU_REASON_MAX,
  type FixNoPush,
  type FixRunRecord,
  type Run,
  type RunFailure,
} from "@andy/contracts";
import {
  GITHUB_API_LIMIT,
  PROTECTED_PATH,
  WORKFLOWS_NOT_ACCEPTED,
  saysPrMoved,
} from "./failure-cause";
import { freePlatformStop } from "./platform-stops";

/**
 * Fix tasks that pushed nothing (AI-1391, ADR-0708). On Dec 29 three PRs sat with a failed review
 * because their fix task answered blockers in text: the executor skipped its publish job, the task
 * was recorded with no cause, and no fix task runs twice on one head (ADR-0178). Now every such
 * task records why, and one a retry can cure gets one more fix task on the head, inside the PR's
 * cap. The retry's own failure is Andy's.
 *
 * The executor's reasons are matched by its fixed sentences (`claude-executor.yml`, "Settle the
 * sync result"). An agent could write the same words; that buys it a retry inside the cap.
 */

/** Starts the control plane's own reason when findings that need a fix got a text answer. */
export const TEXT_ONLY_PREFIX = "The agent said it answered the review findings";

/** The agent claimed a fix or answered in text, and changed no file. */
const TEXT_ONLY = new RegExp(
  `^(The agent reported the checks fixed but changed no file|${TEXT_ONLY_PREFIX})`,
);
/** There was a change, and the executor didn't push it: the project's checks failed on it. */
export const CHECKS_FAILED = /^The executor ran the project's checks after the agent/;
/** There was a change, but the agent said it only answered. */
const ANSWERED_WITH_CHANGE =
  /^The agent said it only answered the review findings but changed files/;
/** `checkFix`: the agent said fixed, and no push of its branch was reported. */
export const NOT_PUSHED = "It finished without pushing a fix to the PR branch.";

/** How long a retry waits after a push GitHub's API limit refused: the limit resets hourly. */
export const PUSH_LIMIT_WAIT_MS = 60 * 60_000;

export interface FixEnd {
  /** The checked record, before `noPush`. */
  record: FixRunRecord;
  /** The publish job's or the change check's own reason, when it gave one. */
  executorError: string | null | undefined;
  /** Why the control plane counts the task as failed. */
  error: string | null;
  summary: string | null;
  failure: RunFailure | null;
}

/** Whether one more look at the head can end differently (`FixNoPush.retry`). */
function curable(end: FixEnd, pushFailed: boolean, reason: string): boolean {
  // A fix after a stopped update from main is already that update's second route (ADR-0664).
  if (end.record.afterSync) return false;
  const { failure } = end;
  // The agent's own `not_fixed` (a design decision, a protected path) repeats on a retry.
  if (!failure) return TEXT_ONLY.test(reason) || ANSWERED_WITH_CHANGE.test(reason);
  if (failure.platform || PROTECTED_PATH.test(reason)) return false;
  // AI-1496: refused until Andy accepts the App's permission.
  if (failure.cause === "result_rejected" && WORKFLOWS_NOT_ACCEPTED.test(reason)) return false;
  // The agent's usage limit is Andy's; GitHub's (the push) clears within the hour the retry waits.
  if (failure.cause === "quota") return pushFailed && GITHUB_API_LIMIT.test(reason);
  return failure.cause === "result_rejected" || failure.cause === "unknown";
}

/** Failures of the work, not of the platform or the account: a stronger model may do better. */
const MODEL_CAUSES = new Set<RunFailure["cause"]>(["checks_failed", "turn_limit", "timeout"]);

/**
 * AI-1507: whether a stronger model could end this differently, where the same one wouldn't
 * (`curable`): the agent gave up, its change failed the project's checks, or it ran out of turns
 * or time. The caller checks that the PR's next fix task does run on another model.
 */
export function strongerModelMayCure(end: FixEnd, noPush: FixNoPush): boolean {
  if (noPush.retry || end.record.afterSync || PROTECTED_PATH.test(noPush.reason)) return false;
  const { failure, record } = end;
  if (!failure) return record.outcome === "not_fixed";
  return !failure.platform && MODEL_CAUSES.has(failure.cause);
}

/** Tiers above `fast`: only these may cure what the fast tier couldn't. */
const STRONGER_THAN_FAST: ReadonlySet<Run["tier"]> = new Set(["frontier", "strong"]);

/** AI-1507: whether `next` runs on a stronger tier and another model than `run`, on the fast tier. */
export function stepsUp(
  run: Pick<Run, "tier" | "route">,
  next: Pick<Run, "tier" | "route">,
): boolean {
  return (
    run.tier === "fast" && STRONGER_THAN_FAST.has(next.tier) && next.route.model !== run.route.model
  );
}

/** Why the executor didn't push the change there was; null when there was none to push. */
function refusalOf({ record, executorError, error }: FixEnd): string | null {
  if (executorError?.trim()) return executorError.trim();
  const said = record.reason ?? "";
  if (CHECKS_FAILED.test(said) || ANSWERED_WITH_CHANGE.test(said)) return said;
  return error === NOT_PUSHED ? error : null;
}

/** Why a fix task ended with nothing pushed; null when it pushed, or its answers were posted. */
export function noPushOf(end: FixEnd): FixNoPush | null {
  const { record, error, failure } = end;
  if (record.pushedSha !== null || (record.outcome === "answered" && !failure)) return null;
  const refused = refusalOf(end);
  const said = [refused, record.reason, error, failure?.evidence, end.summary];
  const reason = (said.find((t) => t?.trim()) ?? "it gave no reason").slice(0, FIX_LIMITS.reason);
  return {
    cause: refused === null ? "no_change" : "push_failed",
    reason,
    retry: curable(end, refused !== null, reason),
  };
}

/**
 * AI-1449 (ADR-0725): the platform fix that `stop`, a fix task the platform failed, waited on
 * closed: why it pushed nothing, now with a retry (`fixes`: the PR's, newest first). `spent`: it was
 * itself the one more try on its commit. Null: it pushed, a newer fix ran on the commit, this
 * close was handled before, or AI-1394's own retry has it.
 */
export function retryAfterPlatformFix(
  stop: Run,
  fixes: readonly Run[],
): FixNoPush | "spent" | null {
  const record = stop.fixRun;
  if (!record || freePlatformStop(stop, fixes)) return null;
  const [newest, earlier] = countedOn(fixes, record.headSha);
  if (newest?.id !== stop.id) return null;
  if (earlier) return "spent";
  const { error, summary, failure } = stop;
  // A task that ended before AI-1391 has no stored reason.
  const noPush =
    record.noPush ?? noPushOf({ record, executorError: null, error, summary, failure });
  return noPush && !noPush.retry ? { ...noPush, retry: true } : null;
}

/** The fix tasks that count on `headSha`: all but a first platform stop (AI-1394). */
const countedOn = (fixes: readonly Run[], headSha: string) =>
  fixes.filter((f) => f.fixRun?.headSha === headSha && !freePlatformStop(f, fixes));

/**
 * Whether `headSha` is the head made by merging main in after main fixed the tests that stopped
 * the PR's fix task on an earlier head (AI-1529): a fix task there is that retry. Until the merge's
 * head is known, any later head counts as it. `fixes`: the PR's, newest first.
 */
export function isMergedHead(fixes: readonly Run[], headSha: string): boolean {
  const before = fixes.find((f) => f.fixRun?.headSha !== headSha)?.fixRun;
  return !!before?.mainRetryAt && (before.mainRetryHeadSha ?? headSha) === headSha;
}

/**
 * The fix task on `headSha` that gets its one retry (`fixes`: the PR's, newest first): the only
 * one that counted on the head, ended with nothing pushed for a cause a retry can cure (for the
 * platform's fault: once its platform fix closed, `retryAfterPlatformFix`). A fix task that was
 * itself the retry after main was fixed gets only that last kind (AI-1547, ADR-0780).
 */
export function noPushRetryWanted(fixes: readonly Run[], headSha: string): Run | null {
  const counted = countedOn(fixes, headSha);
  const [only] = counted;
  if (counted.length !== 1 || !only?.fixRun?.noPush?.retry) return null;
  return isMergedHead(fixes, headSha) && !only.failure?.platform ? null : only;
}

/** Whether the build's PR already has a fix waiting on another head than `headSha`. */
export function otherHeadWaits(build: Run, headSha: string): boolean {
  const wanted = build.prFix?.wantedHeadSha ?? null;
  return wanted !== null && wanted !== headSha;
}

/** Until when the retry of a push that GitHub's API limit refused waits; null: no wait. */
export function noPushHeldUntil(fix: Run): Date | null {
  const noPush = fix.fixRun?.noPush;
  if (noPush?.cause !== "push_failed" || !GITHUB_API_LIMIT.test(noPush.reason)) return null;
  const ended = Date.parse(fix.endedAt ?? "");
  return Number.isNaN(ended) ? null : new Date(ended + PUSH_LIMIT_WAIT_MS);
}

const CAUSE_WORDS: Record<FixNoPush["cause"], string> = {
  no_change: "The agent made no change",
  push_failed: "The platform couldn't push the fix",
};

/** `text` on one line, ended so that a sentence can follow it. */
function sentence(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return /[.!?…]$/.test(line) ? line : `${line}.`;
}

/**
 * A fix task's Needs-you reason: the cause, whether it was the retry, the reason (cut to fit) and
 * `behind`, the sentence naming the tickets its files hold back (never cut).
 */
export function noPushWords(record: FixRunRecord, noPush: FixNoPush, behind: string): string {
  const again = record.afterNoPush ? `, on its second try too (first: ${record.afterNoPush})` : "";
  const head = `${CAUSE_WORDS[noPush.cause]}${again}: `;
  const reason = sentence(noPush.reason);
  const room = Math.max(NEEDS_YOU_REASON_MAX - head.length - behind.length, 1);
  const cut = reason.length > room ? `${reason.slice(0, room - 1).trimEnd()}…` : reason;
  return `${head}${cut}${behind}`;
}

/** What happens next, for the comment below: a retry is promised only when one can start. */
function nextStep(noPush: FixNoPush): string {
  if (noPush.cause === "push_failed" && saysPrMoved(noPush.reason)) {
    return "The PR moved on, so the checks on its new commit decide what happens next; a closed or merged PR needs no fix.";
  }
  const when =
    noPush.cause === "push_failed" && GITHUB_API_LIMIT.test(noPush.reason)
      ? `in about ${PUSH_LIMIT_WAIT_MS / 60_000} minutes, once GitHub's limit has reset`
      : "on its own";
  return `One more fix task starts on this head ${when}, if the PR has one left; you are asked only when it hasn't, or when that one pushes nothing too.`;
}

/** The ticket comment when a fix task pushed nothing and the platform looks at the PR again. */
export function fixAgainComment(
  record: FixRunRecord,
  noPush: FixNoPush,
  summary: string | null,
): string {
  const detail = summary ? `\n\n${summary}` : "";
  return `The fix task for ${record.checks.join(", ")} on PR #${record.number} pushed nothing. ${CAUSE_WORDS[noPush.cause]}: ${sentence(noPush.reason)} ${nextStep(noPush)}${detail}`;
}
