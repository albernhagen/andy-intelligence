import {
  InMemoryCodeHost,
  InMemoryFileLeaseStore,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  NEEDS_YOU_REASON_MAX,
  type HeadCheck,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT } from "./autopilot";
import { whyContext, whyYouReason } from "./autopilot-why";
import { CiFixRuns } from "./ci-fix-runs";
import { FileLeases } from "./file-leases";
import { PUSH_LIMIT_WAIT_MS, noPushWords } from "./fix-no-push";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

// AI-1391: a fix task that pushed nothing says why, and gets one more try when that can help.

const REPO = {
  fullName: "albernhagen/medi",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/medi",
};
const sha = (c: string) => c.repeat(40);
const PR = 40;

/** The executor's words for an agent that answered but claimed fixes it didn't make. */
const NOTHING_POSTED =
  "The agent said it answered the review findings but gave no answers, or claimed fixes it did not make; nothing was posted.";
/** The executor's words when its publish job didn't push, with that job's own reason. */
const publishFailed = (why: string) =>
  `The publish job failure: the change was not pushed or no PR was opened (${why}).`;
const PUBLISH_CANCELLED =
  "The publish job cancelled: the change was not pushed or no PR was opened.";
const GITHUB_LIMIT = publishFailed("API rate limit exceeded for installation ID 1");
const CHECKS_FAILED =
  "The executor ran the project's checks after the agent and they did not pass (the checks didn't all pass); nothing was pushed.";

const check = (name: string, conclusion: "success" | "failure", id: number): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: "15368",
  id,
});
const output = (
  outcome: "fixed" | "not_fixed" | "answered",
  reason = "",
  replies: object[] = [],
) => ({
  outcome,
  summary: "I answered the two open adversarial-review findings.",
  reason,
  verification: [],
  replies,
});
const reply = { finding: "Finding 0", answer: "not_a_problem", evidence: "a.ts:3 covers it" };
const verdict = (headSha: string, severity: string) =>
  [
    "<!-- adversarial-review -->",
    `<!-- reviewed-sha: ${headSha} -->`,
    "### ❌ Adversarial review: 1 blocker or should-fix",
    "",
    "| Severity | Finding | Where | Failing scenario | Fix |",
    "|---|---|---|---|---|",
    `| ${severity} | Finding 0 | \`a.ts:1\` | it breaks | fix it |`,
  ].join("\n");

describe("noPushWords", () => {
  it("GivenALongReason_WhenWorded_ThenItIsCutAndTheTicketsBehindStayWhole", () => {
    const behind = " 2 tickets wait on its files: MEDI-298, MEDI-299.";
    const words = (reason: string) =>
      noPushWords({} as never, { cause: "push_failed", reason, retry: false }, behind);
    expect(words("no\nreason")).toBe(`The platform couldn't push the fix: no reason.${behind}`);
    const long = words("x".repeat(900));
    expect(long).toHaveLength(NEEDS_YOU_REASON_MAX);
    expect(long.endsWith(`x…${behind}`)).toBe(true);
  });
});

describe("a fix task that pushed nothing", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let executor: WorkflowExecutor;
  let fixer: CiFixRuns;
  let leases: FileLeases;
  let queue: InMemoryWatchdogQueue;
  let projectId: string;
  let ticketId: string;
  let branch: string;
  let buildId: string;
  const clock = () => now;

  async function readyTicket(title: string, touches: string[]) {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size: "S",
        sizeReason: "small",
        touches,
      },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    return ticket;
  }

  /** Sets the PR's head, with the adversarial review failed on it over one finding. */
  function reviewFailed(headSha: string, severity = "blocker") {
    const pr = host.pullRequests.get(PR)!;
    pr.pullRequest.headSha = headSha;
    pr.checks = {
      items: [check("ci", "success", 1), check("adversarial-review", "failure", 9)],
      complete: true,
    };
    host.prComments.set(PR, [{ author: "github-actions[bot]", body: verdict(headSha, severity) }]);
  }

  const fixes = async () =>
    (await store.listForTicket(projectId, ticketId))
      .filter((r) => r.step === "fix")
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const ticket = async () => (await tracker.getTicket(projectId, ticketId))!;
  const lastComment = async () =>
    (await tracker.listEvents(projectId, ticketId)).filter((e) => e.kind === "comment").at(-1)
      ?.body ?? "";
  const completed = async () =>
    fixer.checkCompleted((await tracker.getProject(projectId))!, {
      headSha: host.pullRequests.get(PR)!.pullRequest.headSha,
      pullRequestNumbers: [PR],
    });

  async function report(run: Run, result: Partial<RunResult>) {
    now = new Date(now.getTime() + 60_000);
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
    now = new Date(now.getTime() + 60_000);
  }

  /** The PR's review failed on its first head and its fix task reported `result`. */
  async function firstFix(result: Partial<RunResult>, severity = "blocker") {
    reviewFailed(sha("a"), severity);
    await completed();
    const [run] = await fixes();
    await report(run!, result);
    return (await store.get(run!.id))!;
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-30T00:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.requiredChecks = [{ name: "ci", sourceId: null }];
    leases = new FileLeases(new InMemoryFileLeaseStore(), clock);
    executor = new WorkflowExecutor(host);
    queue = new InMemoryWatchdogQueue();
    // As the API wires it: a task ending runs the project's fix dispatch.
    runs = new RunService(
      tracker,
      store,
      executor,
      clock,
      queue,
      async (id) => void (await fixer.next(id)),
      host,
    );
    runs.setFileLeases(leases);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
    fixer.leases = leases;
    projectId = (await tracker.createProject({ name: "Medi", key: "MEDI", repos: [REPO.fullName] }))
      .id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });

    const built = await readyTicket("Red PR", ["apps/web/board.ts"]);
    ticketId = built.id;
    const run = await runs.start(projectId, ticketId, "build");
    buildId = run.id;
    branch = `agent/${built.key}/${run.id}`;
    const url = `${REPO.url}/pull/${PR}`;
    await report(run, { output: buildOutput, branch, pullRequest: url });
    await leases.acquire(projectId, {
      ticketId,
      ticketKey: built.key,
      paths: ["apps/web/board.ts"],
    });
    host.pullRequests.set(PR, {
      pullRequest: {
        number: PR,
        state: "open",
        draft: false,
        title: built.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: sha("a"),
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
  });

  it("GivenAFixWhosePublishJobWasSkipped_WhenReported_ThenOneMoreFixStartsAndAndyIsNotAsked", async () => {
    const first = await firstFix({ output: output("not_fixed", NOTHING_POSTED) });

    expect(first.fixRun?.noPush).toEqual({
      cause: "no_change",
      reason: NOTHING_POSTED,
      retry: true,
    });
    expect((await ticket()).needsAttention).toBe(false);
    const all = await fixes();
    expect(all).toHaveLength(2);
    expect(all[1]!.fixRun).toMatchObject({ headSha: sha("a"), afterNoPush: first.id });
    const { prompt } = await runs.context(all[1]!.id, all[1]!.executor!);
    expect(prompt).toContain("An earlier fix task on this head pushed nothing");
    expect(prompt).toContain("need a code change");
  });

  it("GivenTheRetryChangesNothingEither_WhenReported_ThenTheRowNamesTheCauseAndTheTicketsBehindIt", async () => {
    const behind = await readyTicket("Same file", ["apps/web/board.ts"]);
    await readyTicket("Other file", ["apps/web/other.ts"]);
    const first = await firstFix({ output: output("not_fixed", NOTHING_POSTED) });
    const [, second] = await fixes();
    await report(second!, { output: output("not_fixed", NOTHING_POSTED) });

    const row = await ticket();
    expect(row.needsAttention).toBe(true);
    expect(row.needsYouReason).toMatchObject({ kind: "task_failed", step: "fix" });
    const { reason } = row.needsYouReason as { reason: string };
    expect(reason).toContain(
      `The agent made no change, on its second try too (first: ${first.id})`,
    );
    expect(reason).toContain(`1 ticket waits on its files: ${behind.key}.`);

    await completed();
    await fixer.next(projectId);
    expect(await fixes()).toHaveLength(2);
  });

  it("GivenThePublishJobCouldNotPush_WhenReported_ThenItsReasonIsKeptAndOneMoreFixStarts", async () => {
    const first = await firstFix({
      status: "failed",
      output: output("fixed"),
      executorError: PUBLISH_CANCELLED,
    });

    expect(first.fixRun?.noPush).toEqual({
      cause: "push_failed",
      reason: PUBLISH_CANCELLED,
      retry: true,
    });
    expect((await ticket()).needsAttention).toBe(false);
    expect(await lastComment()).toContain("Started a fix task");
    expect(await fixes()).toHaveLength(2);
  });

  it.each([
    ["pushed to", publishFailed("the PR was pushed to while the fix ran"), { headSha: sha("b") }],
    [
      "refused by git",
      publishFailed("git push failed: ! [rejected] (fetch first)"),
      { headSha: sha("b") },
    ],
    [
      "closed",
      publishFailed("the PR was closed or merged while the fix ran"),
      { state: "closed" as const },
    ],
  ])(
    "GivenAPrThatMovedOnMeanwhile_When%s_ThenNoRetryIsPromisedOrStarted",
    async (_, executorError, moved) => {
      reviewFailed(sha("a"));
      await completed();
      const [run] = await fixes();
      Object.assign(host.pullRequests.get(PR)!.pullRequest, moved);
      await report(run!, { status: "failed", output: output("fixed"), executorError });

      expect(await fixes()).toHaveLength(1);
      expect(await lastComment()).toContain("The PR moved on, so the checks on its new commit");
      expect(await lastComment()).not.toContain("One more fix task");
      expect((await ticket()).needsAttention).toBe(false);
      expect((await store.get(buildId))!.prFix).toMatchObject({ wantedHeadSha: null });

      if (!("headSha" in moved)) return;
      reviewFailed(moved.headSha);
      await completed();
      const [, next] = await fixes();
      expect(next!.fixRun).toMatchObject({ headSha: sha("b"), afterNoPush: null });
    },
  );

  it.each([
    ["the PR moved on", publishFailed("the PR was pushed to while the fix ran")],
    ["GitHub's limit refused the push", GITHUB_LIMIT],
  ])(
    "GivenANewerHeadWhoseChecksFailedWhileTheFixRan_When%s_ThenTheNewerHeadGetsItsFixAtOnce",
    async (_, executorError) => {
      reviewFailed(sha("a"));
      await completed();
      const [run] = await fixes();
      reviewFailed(sha("b"));
      await completed();
      expect((await store.get(buildId))!.prFix).toMatchObject({
        wantedHeadSha: sha("b"),
        waiting: "ticket_busy",
      });

      await report(run!, { status: "failed", output: output("fixed"), executorError });

      const all = await fixes();
      expect(all).toHaveLength(2);
      expect(all[1]!.fixRun).toMatchObject({ headSha: sha("b"), afterNoPush: null });
      expect((await ticket()).needsAttention).toBe(false);
    },
  );

  it.each(["API rate limit exceeded for installation ID 1", "You hit a secondary rate limit"])(
    "GivenAPushGitHubsLimitRefused_When%s_ThenTheRetryWaitsForTheReset",
    async (why) => {
      const first = await firstFix({
        status: "failed",
        output: output("fixed"),
        executorError: publishFailed(why),
      });
      expect(first).toMatchObject({
        failure: { cause: "quota" },
        fixRun: { noPush: { cause: "push_failed", retry: true } },
      });
      expect(await lastComment()).toContain("in about 60 minutes");
      expect((await ticket()).needsAttention).toBe(false);

      // Neither a dispatch nor another check result starts it early.
      const held = Date.parse(first.endedAt!) + PUSH_LIMIT_WAIT_MS;
      now = new Date(held - 1);
      await completed();
      await fixer.next(projectId);
      expect(await fixes()).toHaveLength(1);
      expect((await store.get(buildId))!.prFix).toMatchObject({
        wantedHeadSha: sha("a"),
        waiting: "github_limit",
      });
      expect(queue.takeDue(now).filter((c) => c.kind === "dispatch")).toEqual([]);

      now = new Date(held + 60_000);
      expect(queue.takeDue(now)).toEqual([{ kind: "dispatch", projectId, at: now.toISOString() }]);
      await fixer.next(projectId);
      const all = await fixes();
      expect(all).toHaveLength(2);
      expect(all[1]!.fixRun).toMatchObject({ headSha: sha("a"), afterNoPush: first.id });
    },
  );

  it("GivenTheFixCapIsSpent_WhenGitHubsLimitRefusesTheLastPush_ThenAndyIsAskedWithoutTheWait", async () => {
    await firstFix({ output: output("fixed"), branch, headSha: sha("b") });
    reviewFailed(sha("b"));
    await completed();
    const [, second] = await fixes();
    await report(second!, {
      status: "failed",
      output: output("fixed"),
      executorError: GITHUB_LIMIT,
    });

    expect((await ticket()).needsYouReason).toMatchObject({ kind: "system", cause: "fix_cap" });
  });

  it("GivenTheAgentHitItsUsageLimit_WhenReported_ThenAndyIsAskedAndNoOtherTryIsClaimed", async () => {
    const first = await firstFix({ status: "failed", summary: "Claude usage limit reached" });

    expect(first).toMatchObject({
      failure: { cause: "quota" },
      fixRun: { noPush: { cause: "no_change", retry: false } },
    });
    expect(await fixes()).toHaveLength(1);
    expect(queue.queued.size).toBe(0);
    const row = await ticket();
    expect(row.needsAttention).toBe(true);
    const why = whyYouReason(
      { type: "ticket", ticket: row, openQuestions: 0 },
      whyContext(true, null, now),
    );
    expect(why).toBe("fix_pushed_nothing");
    for (const said of [AUTOPILOT_ASK_TEXT[why!], await lastComment()]) {
      expect(said).not.toMatch(/another|already/);
      expect(said).toMatch(/no more fix tasks start/);
    }
  });

  it.each([
    [
      "the project's checks failed on the agent's change",
      { output: output("not_fixed", CHECKS_FAILED) },
      "push_failed",
      "The platform couldn't push the fix: The executor ran",
    ],
    [
      "the agent said it can't be fixed there",
      { output: output("not_fixed", "It needs a design decision.") },
      "no_change",
      "The agent made no change: It needs a design decision.",
    ],
    [
      "the change touches a protected path",
      {
        status: "failed" as const,
        output: output("fixed"),
        executorError: "The change was refused: infra/a.tf: protected (infra/**)",
      },
      "push_failed",
      "The platform couldn't push the fix: The change was refused",
    ],
  ])("GivenACauseARetryRepeats_When%s_ThenAndyIsAskedAtOnce", async (_, result, cause, words) => {
    const first = await firstFix(result);

    expect(first.fixRun?.noPush).toMatchObject({ cause, retry: false });
    const row = await ticket();
    expect(row.needsAttention).toBe(true);
    expect((row.needsYouReason as { reason: string }).reason).toContain(words);
    expect(await fixes()).toHaveLength(1);
  });

  it("GivenATextAnswerToABlocker_WhenReported_ThenItIsNoFailedFixAndNothingCountsAsFixed", async () => {
    const first = await firstFix({ output: output("answered", "", [reply]) });

    expect(first).toMatchObject({ status: "succeeded", fixRun: { outcome: "not_fixed" } });
    expect(first.fixRun?.noPush).toMatchObject({ cause: "no_change", retry: true });
    expect(host.reruns).toEqual([]);
    expect(await fixes()).toHaveLength(2);
  });

  it("GivenATextAnswerToAQuestion_WhenReported_ThenTheReviewReadsItAndNoFixIsRetried", async () => {
    const first = await firstFix({ output: output("answered", "", [reply]) }, "question");

    expect(first.fixRun).toMatchObject({ outcome: "answered" });
    expect(first.fixRun?.noPush ?? null).toBeNull();
    expect(host.reruns).toEqual([9]);
    expect(await fixes()).toHaveLength(1);
  });

  it("GivenTheFixCapIsSpent_WhenTheLastFixPushedNothing_ThenTheCapFlagNamesTheTicketsBehind", async () => {
    const behind = await readyTicket("Same file", ["apps/web/board.ts"]);
    await firstFix({ output: output("fixed"), branch, headSha: sha("b") });
    reviewFailed(sha("b"));
    await completed();
    const [, second] = await fixes();
    await report(second!, { output: output("not_fixed", NOTHING_POSTED) });

    expect(await fixes()).toHaveLength(2);
    const row = await ticket();
    expect(row.needsYouReason).toMatchObject({ kind: "system", cause: "fix_cap" });
    expect((row.needsYouReason as { note: string }).note).toContain(
      `1 ticket waits on its files: ${behind.key}.`,
    );
    expect((await store.get(buildId))!.prFix).toMatchObject({ capFlaggedHeadSha: sha("b") });
  });

  it("GivenAnswersThePublishJobCouldNotPost_WhenReported_ThenItIsAPushFailure", async () => {
    const failed = {
      status: "failed" as const,
      output: output("answered", "", [reply]),
      executorError: PUBLISH_CANCELLED,
    };
    const first = await firstFix(failed, "question");

    expect(first.fixRun?.noPush).toMatchObject({ cause: "push_failed", retry: true });
    expect(host.reruns).toEqual([]);
    expect(await fixes()).toHaveLength(2);
  });

  it.each([
    ["failed" as const, true],
    ["cancelled" as const, false],
  ])(
    "GivenAFixThat%sWithoutReporting_WhenTheWatchdogLooks_ThenARetryStartsOnlyWhenItFailed",
    async (status, retried) => {
      reviewFailed(sha("a"));
      await completed();
      const [run] = await fixes();
      vi.spyOn(executor, "status").mockResolvedValue({ status } as never);
      now = new Date(Date.parse(run!.deadline!) + 1);
      expect(await runs.checkDeadline(run!.id)).toBe(retried ? "retried" : "flagged");

      expect((await ticket()).needsAttention).toBe(!retried);
      expect(await fixes()).toHaveLength(retried ? 2 : 1);
    },
  );

  it("GivenAFixPastItsDeadline_WhenTheWatchdogEndsIt_ThenTheCauseIsKeptAndAndyIsAsked", async () => {
    reviewFailed(sha("a"));
    await completed();
    const [run] = await fixes();
    now = new Date(Date.parse(run!.deadline!) + 1);
    await runs.checkDeadline(run!.id);

    expect((await store.get(run!.id))!.fixRun?.noPush).toMatchObject({
      cause: "no_change",
      retry: false,
    });
    expect((await ticket()).needsAttention).toBe(true);
  });
});
