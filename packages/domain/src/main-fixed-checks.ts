import {
  SYNC_LIMITS,
  SYNC_STOP_OUTCOMES,
  type CodeHost,
  type PullRequest,
  type Run,
  type RunStore,
  type SyncRunRecord,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { fixRunsOf } from "./fix-cap-note";
import { isMergedHead, stepsUp } from "./fix-no-push";
import { isPlatformStop } from "./platform-stops";
import { dropFlag } from "./sync-flags";

/**
 * AI-1529 (ADR-0765): a fix task or update from main that stopped because the project's checks
 * failed on main's own broken tests. On Dec 31 41 tests broke on main; every fix and update from
 * main that ran meanwhile stopped on them, and stayed stopped after main was fixed. Once a merge
 * to main since the task started changes a test file the failed checks named, the task's one retry
 * on that head is likely to end differently, so it starts then:
 * - an update from main runs again, without its 24-hour wait (`mainFixedSync`);
 * - a fix task's PR gets main merged in, and its checks and reviews run on the new head. Failing
 *   ones start the retry there. Only for test files the PR doesn't change (`mainRetryDue`).
 *
 * The file names come from check output, which a PR's code writes: they are only compared with the
 * paths main changed, and a match buys one task per head.
 */

/** A test file by its name (`a.test.ts`, `a_test.go`, `test_a.py`, `a.tftest.hcl`, `ATest.java`). */
const TEST_NAME = /(^|[._-])(tf)?(tests?|specs?)[._-]/i;
const TEST_CLASS = /[a-z0-9](Tests?|Spec)\.[a-z]+$/;
const TEST_FOLDER = /(^|\/)(tests?|__tests__|specs?)\//;
const EXTENSION = /[^/]\.[a-z][a-z0-9]{0,9}$/i;
/** What test runners print before a file that passed or was skipped, and before one that failed. */
const PASSED = new Set(["✓", "✔", "√", "↓", "PASS", "ok"]);
const FAILED = new Set(["FAIL", "FAILED", "failed", "not", "❯", "×", "✗", "✘", "✖"]);
/** ANSI colour codes, which runners wrap those marks in. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function isTestFile(path: string): boolean {
  if (!EXTENSION.test(path) || path.startsWith("//") || path.includes("node_modules/"))
    return false;
  const name = path.slice(path.lastIndexOf("/") + 1);
  return TEST_NAME.test(name) || TEST_CLASS.test(name) || TEST_FOLDER.test(path);
}

/**
 * The test files `texts` (reasons, check output) name, capped. Those after a passed or skipped mark
 * are left out, up to a failed mark or the line's end: a task's reason has the lines joined, and
 * Vitest prints the project between the mark and the file. `max`: files kept at most.
 */
export function testFilesIn(
  texts: readonly (string | null)[],
  max: number = SYNC_LIMITS.failedFiles,
): string[] {
  const found = new Set<string>();
  for (const line of texts.flatMap((text) => (text ?? "").replace(ANSI, "").split("\n"))) {
    let passed = false;
    for (const word of line.split(/[\s"'`()<>[\]{},;:|=*]+/)) {
      if (PASSED.has(word)) passed = true;
      else if (FAILED.has(word)) passed = false;
      const path = word.replace(/^(\.\/)+/, "").replace(/\.+$/, "");
      if (!passed && path.length <= SYNC_LIMITS.path && isTestFile(path)) found.add(path);
    }
  }
  return [...found].slice(0, max);
}

/** Whether `named` is the repo's `path`: check output also prints package paths and full ones. */
const isPath = (path: string, named: string) =>
  path === named ||
  path.endsWith(`/${named}`) ||
  (named.startsWith("/") && named.endsWith(`/${path}`));

type Host = Pick<CodeHost, "listCommitsBetween">;

/**
 * The files main changed since the stopped task started that its failed checks named, from one
 * compare. Empty when none, unknown or not read (logged): the stop then holds as before.
 */
async function fixedOnMain(
  host: Host,
  repo: string,
  record: Pick<SyncRunRecord, "mainSha" | "failedFiles">,
  baseRef: string,
): Promise<string[]> {
  const failed = record.failedFiles ?? [];
  if (!record.mainSha || failed.length === 0) return [];
  try {
    const range = await host.listCommitsBetween(repo, record.mainSha, baseRef);
    const changed = range?.files?.items ?? [];
    return changed.filter((path) => failed.some((named) => isPath(path, named)));
  } catch (err) {
    log("WARNING", "main's changes since a stopped task not read", { repo, error: String(err) });
    return [];
  }
}

function log(severity: "INFO" | "WARNING", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "main-fixed-checks", ...fields }));
}

/**
 * Whether main fixed the checks that stopped the update from main on the PR's head, so its one
 * retry needn't wait. Never when the head had another update after the stop (the retry), or the
 * platform caused the stop (AI-1394 has its own rule). `runs` is the ticket's, newest first.
 */
export async function mainFixedSync(
  host: Host,
  repo: string,
  pr: Pick<PullRequest, "headSha" | "baseRef">,
  runs: readonly Run[],
  ofPr: (record: SyncRunRecord) => boolean,
): Promise<boolean> {
  const stop = runs.find((r) => r.step === "sync" && r.syncRun && ofPr(r.syncRun));
  const record = stop?.syncRun;
  if (!stop || record?.headSha !== pr.headSha || record.outcome !== "checks_failed") return false;
  const stoppedBefore = runs.some(
    ({ id, syncRun: s }) =>
      id !== stop.id &&
      s?.headSha === pr.headSha &&
      ofPr(s) &&
      s.outcome !== null &&
      SYNC_STOP_OUTCOMES.includes(s.outcome),
  );
  if (stoppedBefore || isPlatformStop(stop)) return false;
  return (await fixedOnMain(host, repo, record, pr.baseRef)).length > 0;
}

/** Whether failing tests kept this fix task's change from being pushed. */
export function isTestStop(fix: Run): boolean {
  const record = fix.fixRun;
  return record?.outcome === "not_fixed" && !!record.failedFiles?.length && !isPlatformStop(fix);
}

/** The newest fix task on `headSha` that failing tests stopped. */
const testStopOn = (fixes: readonly Run[], headSha: string) =>
  fixes.find((f) => f.fixRun?.headSha === headSha && isTestStop(f));

/**
 * Whether `retry` was the retry of `first` on a stronger model (ADR-0764), and pushed nothing. One
 * cancelled by hand is no reason to start another; one past its deadline also ends `cancelled`.
 */
function strongerRetryFailed(retry: Run, first: Run): boolean {
  const { afterNoPush, noPush } = retry.fixRun ?? {};
  if (afterNoPush !== first.id || !noPush || !stepsUp(first, retry)) return false;
  return retry.status !== "cancelled" || retry.failure?.cause === "timeout";
}

/**
 * The last fix task on `headSha` when its PR may get a retry with main merged in (`fixes`: the
 * PR's, newest first): failing tests stopped it, or the fix task it retried on a stronger model
 * (AI-1547, ADR-0780), and no other fix task ran there. Null when that head is itself such a merge
 * (`isMergedHead`). A fix after a stopped update from main is left to that update's own retry.
 */
export function mainRetryOf(fixes: readonly Run[], headSha: string): Run | null {
  const onHead = fixes.filter((f) => f.fixRun?.headSha === headSha);
  const [newest, first] = onHead;
  if (!newest || newest !== fixes[0] || onHead.length > 2 || !testStopOn(fixes, headSha))
    return null;
  if (first && !strongerRetryFailed(newest, first)) return null;
  if (onHead.some((f) => f.fixRun?.afterSync ?? f.fixRun?.mainRetryAt)) return null;
  return isMergedHead(fixes, headSha) ? null : newest;
}

/** Whether the PR's newest fix task may get that retry, on the head it ran on. */
export const mayRetryOnMain = (fixes: readonly Run[]): boolean =>
  mainRetryOf(fixes, fixes[0]?.fixRun?.headSha ?? "") !== null;

/**
 * Records `headSha`, whose checks have finished, as the head made by merging main in for the PR's
 * newest fix task, when that isn't known yet: GitHub makes the merge after it answers. A fix on a
 * later head may then get a retry of its own. Returns `fixes` with the record in it.
 */
export async function noteMergedHead(
  runStore: Pick<RunStore, "update">,
  fixes: readonly Run[],
  headSha: string,
): Promise<readonly Run[]> {
  const [newest, ...older] = fixes;
  const record = newest?.fixRun;
  if (!newest || !record?.mainRetryAt || record.mainRetryHeadSha || record.headSha === headSha) {
    return fixes;
  }
  const fixRun = { ...record, mainRetryHeadSha: headSha };
  await runStore.update(newest.id, { fixRun }, [newest.status]);
  return [{ ...newest, fixRun }, ...older];
}

/**
 * The fix task on the PR's head whose retry is due (`mainRetryOf`), and the test files main changed
 * that the checks failed in and the PR doesn't change, since the newest fix task there that failing
 * tests stopped started. Null when there is none, or GitHub didn't list all of the PR's files.
 */
export async function mainRetryDue(
  host: Host & Pick<CodeHost, "listChangedFiles">,
  repo: string,
  pr: Pick<PullRequest, "number" | "headSha" | "baseRef">,
  fixes: readonly Run[],
): Promise<{ stop: Run; files: string[] } | null> {
  const stop = mainRetryOf(fixes, pr.headSha);
  const tests = testStopOn(fixes, pr.headSha)?.fixRun;
  if (!stop || !tests) return null;
  const fixed = await fixedOnMain(host, repo, tests, pr.baseRef);
  if (fixed.length === 0) return null;
  const { items, complete } = await host.listChangedFiles(repo, pr.number);
  if (!complete) return null;
  const own = new Set(items.flatMap((f) => [f.path, f.previousPath ?? f.path]));
  const files = fixed.filter((path) => !own.has(path));
  return files.length > 0 ? { stop, files } : null;
}

export interface MainRetryDeps {
  host: Pick<CodeHost, "updateBranch">;
  tracker: Pick<WorkTracker, "updateTicket" | "addComment" | "listQuestions">;
  runStore: Pick<RunStore, "update">;
  now: () => Date;
}

/**
 * Starts the retry of the fix task `stop`: GitHub merges main into the PR, whose checks and
 * reviews then run on the new head. A PR that conflicts with main is left to its update from
 * main, which makes the same new head. A refused merge is logged; the next look tries it again.
 */
export async function mergeFixedMain(
  d: MainRetryDeps,
  look: { repo: string; pr: PullRequest; ticket: Ticket; stop: Run; files: readonly string[] },
): Promise<void> {
  const { repo, pr, ticket, stop, files } = look;
  const fields = { ticket: ticket.key, pr: pr.number, fix: stop.id };
  try {
    const merged = await d.host.updateBranch(repo, pr.number, pr.headSha);
    log("INFO", "main merged in after it fixed a stopped fix's tests", { ...fields, merged });
    if (merged === "updated") {
      await spendMainRetry(d.runStore, stop, d.now());
      const said = `A later merge to main changed ${files.slice(0, 5).join(", ")}, where a fix task's checks failed, so main was merged into PR #${pr.number}. Its checks and reviews run again; if they still fail, one more fix task starts, if the PR has one left.`;
      await dropStoppedFixFlag(d, ticket, stop, said);
    } else if (merged === "conflict" && pr.conflicts === true) {
      await spendMainRetry(d.runStore, stop, d.now());
    }
  } catch (err) {
    log("WARNING", "main not merged in for a stopped fix", { ...fields, error: String(err) });
  }
}

/** Marks `stop` as retried with main merged in: no other such retry, and the PR's first is free. */
export async function spendMainRetry(
  runStore: Pick<RunStore, "update">,
  stop: Run,
  now: Date,
): Promise<void> {
  if (!stop.fixRun) return;
  const fixRun = { ...stop.fixRun, mainRetryAt: now.toISOString() };
  await runStore.update(stop.id, { fixRun }, [stop.status]);
}

/** Says `said` on the ticket, and drops its Needs-you flag when `stop` raised it. */
async function dropStoppedFixFlag(
  { tracker, now }: Pick<MainRetryDeps, "tracker" | "now">,
  ticket: Ticket,
  stop: Run,
  said: string,
): Promise<void> {
  const reason = ticket.needsYouReason;
  if (ticket.needsAttention && reason?.kind === "task_failed" && reason.runId === stop.id) {
    await dropFlag(tracker, ticket, now(), said);
  } else {
    await tracker.addComment(ticket.projectId, ticket.id, said, "system");
  }
}

/**
 * The fix task among `runs` that flagged `ticket` and an update from main may retry: failing tests
 * stopped it, or it is the retry `mainRetryOf` allows (AI-1547: one that gave up after a test
 * stop). Else null.
 */
export function stoppedFixOf(
  ticket: Pick<Ticket, "needsYouReason">,
  runs: readonly Run[],
): Run | null {
  const reason = ticket.needsYouReason;
  if (reason?.kind !== "task_failed") return null;
  const flagged = runs.find((r) => r.id === reason.runId);
  if (!flagged?.fixRun) return null;
  if (isTestStop(flagged)) return flagged;
  const { buildRunId, headSha, pullRequest } = flagged.fixRun;
  const fixes = fixRunsOf(runs, buildRunId, buildRunId ? null : pullRequest);
  return mainRetryOf(fixes, headSha)?.id === flagged.id ? flagged : null;
}
