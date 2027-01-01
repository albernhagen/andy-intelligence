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
  type TicketOverrides,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT } from "./autopilot";
import { whyContext, whyYouReason } from "./autopilot-why";
import { CiFixRuns } from "./ci-fix-runs";
import { FileLeases } from "./file-leases";
import { PUSH_LIMIT_WAIT_MS, noPushRetryWanted, noPushWords } from "./fix-no-push";
import { CAUSE_RULES, needsYouAdvice } from "./needs-you-reason";
import { PlatformFixes, isPlatformFix } from "./platform-fixes";
import { RunService, type RunResult } from "./runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";
import { TicketService } from "./tickets";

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

describe("noPushRetryWanted after main was merged in for an earlier stopped fix (AI-1547)", () => {
  it.each([
    ["on the merge's head", sha("b"), null, null],
    ["on the merge's head, by the platform, whose fix closed", sha("b"), { platform: true }, "f2"],
    ["on a later head", sha("c"), null, "f2"],
  ])("GivenAFixThatPushedNothing_%s_WhenAsked_ThenItsRetryIs", (_, headSha, failure, wanted) => {
    const noPush = { cause: "no_change", reason: "r", retry: true };
    const fixes = [
      { id: "f2", failure, fixRun: { headSha, noPush } },
      { id: "f1", fixRun: { headSha: sha("a"), mainRetryAt: "x", mainRetryHeadSha: sha("b") } },
    ] as unknown as Run[];
    expect(noPushRetryWanted(fixes, headSha)?.id ?? null).toBe(wanted);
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

  async function readyTicket(title: string, touches: string[], size: "S" | "M" = "S") {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size,
        sizeReason: "sized",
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

    await openPr("S");
  });

  /** A built ticket of `size` whose PR is open: a small one builds on the fast tier. */
  async function openPr(size: "S" | "M", overrides: TicketOverrides = {}) {
    const built = await readyTicket("Red PR", ["apps/web/board.ts"], size);
    ticketId = built.id;
    await tracker.updateTicket(projectId, ticketId, { fields: { overrides } }, "andy");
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
  }

  describe("on the fast model, with a build on a stronger one (AI-1507)", () => {
    beforeEach(() => openPr("M"));

    const gaveUp = { output: output("not_fixed", "I could not find the cause.") };
    const outOf = (summary: string) => ({ status: "failed" as const, summary });

    it.each([
      ["gave up", gaveUp, null],
      ["failed the project's checks", { output: output("not_fixed", CHECKS_FAILED) }, null],
      ["ran out of turns", outOf("Agent stopped: error_max_turns"), "turn_limit"],
    ])(
      "GivenAFirstFixThat%s_WhenReported_ThenOneMoreRunsOnTheBuildsTier",
      async (_, result, cause) => {
        const first = await firstFix(result);

        expect(first.failure?.cause ?? null).toBe(cause);
        expect(first).toMatchObject({ tier: "fast", fixRun: { noPush: { retry: true } } });
        expect((await ticket()).needsAttention).toBe(false);
        const all = await fixes();
        expect(all).toHaveLength(2);
        expect(all[1]).toMatchObject({ tier: "strong", route: { model: "opus" } });
        expect(all[1]!.fixRun).toMatchObject({ headSha: sha("a"), afterNoPush: first.id });

        await report(all[1]!, result);
        expect((await ticket()).needsAttention).toBe(true);
        expect(await fixes()).toHaveLength(2);
      },
    );

    it("GivenMainFixedTheTestThatStoppedTheFirstFixMeanwhile_WhenReported_ThenItsRetryRunsWithMainMergedIn", async () => {
      // AI-1529: the head's one retry; on the old head it would stop on the same test.
      host.commitRanges.set(`${InMemoryCodeHost.DEFAULT_TIP}...main`, {
        status: "ahead",
        commits: { items: [], complete: true },
        files: { items: ["infra/plan.test.ts"], complete: true },
      });
      const reason = `${CHECKS_FAILED} FAIL infra/plan.test.ts`;
      const first = await firstFix({ output: output("not_fixed", reason) });

      expect(first.fixRun?.noPush?.retry).toBe(true);
      expect(host.branchUpdates).toEqual([{ fullName: REPO.fullName, number: PR, sha: sha("a") }]);
      expect(await fixes()).toHaveLength(1);
    });

    it("GivenAFirstFixPastItsDeadline_WhenTheWatchdogEndsIt_ThenOneMoreRunsOnTheBuildsTier", async () => {
      reviewFailed(sha("a"));
      await completed();
      const [run] = await fixes();
      now = new Date(Date.parse(run!.deadline!) + 60_000);
      await runs.checkDeadline(run!.id);

      expect((await fixes()).map((r) => r.tier)).toEqual(["fast", "strong"]);
      expect((await ticket()).needsAttention).toBe(false);
    });

    it.each([
      [
        "a blocker in its environment",
        { blockers: [{ kind: "missing_credential", detail: "no key" }] },
      ],
      ["a protected path", { reason: "infra/main.tf: protected (infra/**)" }],
    ])("GivenAFirstFixStoppedBy_%s_WhenReported_ThenAndyIsAsked", async (_, over) => {
      await firstFix({ output: { ...gaveUp.output, ...over } });

      expect(await fixes()).toHaveLength(1);
      expect((await ticket()).needsAttention).toBe(true);
    });
  });

  it("GivenABuildOnTheCheapTier_WhenTheFastFixGivesUp_ThenNoWeakerModelTriesAgain", async () => {
    await openPr("M", { tier: "cheap" });

    const first = await firstFix({ output: output("not_fixed", "I could not find the cause.") });

    expect(first.tier).toBe("fast");
    expect(await fixes()).toHaveLength(1);
    expect((await ticket()).needsAttention).toBe(true);
  });

  it("GivenASmallTicketsFix_WhenItGivesUp_ThenTheSameModelIsNotTriedAgain", async () => {
    await firstFix({ output: output("not_fixed", "I could not find the cause.") });

    expect(await fixes()).toHaveLength(1);
    expect((await ticket()).needsAttention).toBe(true);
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

  it("GivenTheAppLacksWorkflowsWrite_WhenTheFixIsRefused_ThenNoSecondFixStartsAndAndyIsAsked", async () => {
    const first = await firstFix({
      status: "failed",
      output: output("fixed"),
      executorError: publishFailed(
        "the fix changes a workflow file, and the GitHub App hasn't accepted workflows write on this repo",
      ),
    });

    expect(first.failure).toMatchObject({ cause: "result_rejected", platform: false });
    expect(await fixes()).toHaveLength(1);
    const flagged = await ticket();
    expect(flagged.needsAttention).toBe(true);
    const { nextStep } = needsYouAdvice(flagged)!;
    expect(nextStep).toContain("workflows permission");
    expect(nextStep).toContain("Then finish the fix on the PR");
    expect(await lastComment()).toContain("Accept the GitHub App's workflows permission");
  });

  it("GivenTheAgentHitItsUsageLimit_WhenReported_ThenAndyIsAskedAndNoOtherTryIsClaimed", async () => {
    const first = await firstFix({ status: "failed", summary: "Claude usage limit reached" });

    expect(first).toMatchObject({
      failure: { cause: "quota" },
      fixRun: { noPush: { cause: "no_change", retry: false } },
    });
    expect(await fixes()).toHaveLength(1);
    // Only the started tasks' own runner checks (AI-1495).
    expect([...queue.queued.values()].filter((c) => c.kind !== "runner")).toEqual([]);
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

  // AI-1449 (ADR-0725): a fix task the platform failed runs once more when its platform fix closes.
  describe("whose platform fix closed", () => {
    const TOO_BIG = publishFailed("The change is 23178325 bytes; the cap is 5242880");
    const STOPPED = { status: "failed" as const, output: output("fixed"), executorError: TOO_BIG };
    let ai: string;
    let platformFixes: PlatformFixes;

    beforeEach(async () => {
      ai = (await tracker.createProject({ name: "AI", key: "AI", repos: ["a/ai"] })).id;
      const service = new TicketService(tracker, null, async () => {}, clock);
      platformFixes = new PlatformFixes(tracker, () => service, runs, store, ai, clock);
      runs.setPlatformFixer(platformFixes);
      queue.takeDue(new Date("2027-01-01T00:00:00.000Z"));
    });

    const openFix = async () =>
      (await tracker.listTickets(ai)).find(
        (t) => isPlatformFix(t) && t.stage !== "done" && t.stage !== "cancelled",
      )!;
    /** Closes the open platform fix and handles that event; the closed fix, to handle it again. */
    async function close(to: "done" | "cancelled" = "done") {
      const fix = await openFix();
      const stage = { to, forced: true, reason: null };
      const closed = await tracker.updateTicket(ai, fix.id, { stage }, "system");
      await platformFixes.closed(closed);
      return closed;
    }
    /** Delivers the project's dispatches queued by now. */
    async function tick() {
      now = new Date(now.getTime() + 5_000);
      const due = queue.takeDue(now).filter((c) => c.kind === "dispatch");
      for (const c of due) await fixer.next(c.projectId);
      return due.length;
    }
    const comments = async (words: string, id = ticketId) =>
      (await tracker.listEvents(projectId, id)).filter(
        (e) => e.kind === "comment" && e.body?.includes(words),
      );
    const moveTicket = (to: "in_progress" | "ready_for_review") =>
      tracker.updateTicket(
        projectId,
        ticketId,
        { stage: { to, forced: true, reason: null } },
        "andy",
      );

    it("GivenThePrStillOnTheCommit_WhenDone_ThenOneMoreFixStartsAndTheTicketSaysSo", async () => {
      const first = await firstFix(STOPPED);
      expect(first).toMatchObject({
        failure: { cause: "executor_limit", platform: true },
        fixRun: { noPush: { retry: false } },
      });
      const { key } = await openFix();
      expect((await ticket()).blockedBy).toEqual([key]);
      await fixer.next(projectId);
      expect(await fixes()).toHaveLength(1);

      await close();
      expect(await lastComment()).toBe(
        `Platform fix ${key} is Done: its fix task on PR #${PR} runs again on the same commit.`,
      );
      expect(await tick()).toBe(1);

      const all = await fixes();
      expect(all).toHaveLength(2);
      expect(all[1]!.fixRun).toMatchObject({ headSha: sha("a"), afterNoPush: first.id });
      expect((await ticket()).needsAttention).toBe(false);
    });

    it("GivenAnInProgressTicketHeldInReady_WhenDone_ThenItGoesBackToInProgressAndItsFixStarts", async () => {
      reviewFailed(sha("a"));
      await moveTicket("in_progress");
      await completed();
      const [run] = await fixes();
      await report(run!, STOPPED);
      expect((await ticket()).stage).toBe("ready");

      await close();
      await tick();
      expect((await ticket()).stage).toBe("in_progress");
      expect(await fixes()).toHaveLength(2);
    });

    it.each([
      ["paused", { paused: true }, { paused: false }],
      ["builds_off", { buildEnabled: false }, { buildEnabled: true }],
    ] as const)(
      "GivenTheProjectIs%s_WhenDone_ThenTheFixStaysWantedAndALaterDispatchStartsIt",
      async (waiting, off, on) => {
        await firstFix(STOPPED);
        await tracker.updateProject(projectId, off);
        await close();
        await tick();
        expect(await fixes()).toHaveLength(1);
        const wanted = { wantedHeadSha: sha("a"), waiting };
        expect((await store.get(buildId))!.prFix).toMatchObject(wanted);

        await tracker.updateProject(projectId, on);
        await fixer.next(projectId);
        expect(await fixes()).toHaveLength(2);
      },
    );

    it("GivenAnotherTaskOfTheTicketRuns_WhenDone_ThenTheFixWaitsForItToEnd", async () => {
      const first = await firstFix(STOPPED);
      const { route, tier, prompt, maxTurns } = first;
      const deadline = new Date(now.getTime() + 60 * 60_000).toISOString();
      const other = await store.create({
        ...{ projectId, ticketId, step: "sync", route, tier, prompt, maxTurns, deadline },
        ...{ attempt: 1, retryOf: null },
      });
      await close();
      await tick();
      expect(await fixes()).toHaveLength(1);
      expect((await store.get(buildId))!.prFix).toMatchObject({
        wantedHeadSha: sha("a"),
        waiting: "ticket_busy",
      });

      await store.update(other.id, { status: "cancelled" }, ["queued"]);
      await fixer.next(projectId);
      expect(await fixes()).toHaveLength(2);
    });

    it.each([
      ["has a new commit", { headSha: sha("b") }],
      ["is closed", { state: "closed" as const }],
      ["is merged", { state: "merged" as const }],
    ])("GivenAPrThat%s_WhenDone_ThenNoFixStartsForTheOldCommit", async (_, moved) => {
      await firstFix(STOPPED);
      Object.assign(host.pullRequests.get(PR)!.pullRequest, moved);
      await close();
      await tick();
      await fixer.next(projectId);

      expect(await fixes()).toHaveLength(1);
      expect(await comments("runs again on the same commit")).toEqual([]);
      expect((await ticket()).needsAttention).toBe(false);
      if (!("headSha" in moved)) return;
      reviewFailed(moved.headSha);
      await completed();
      expect((await fixes())[1]!.fixRun).toMatchObject({ headSha: sha("b"), afterNoPush: null });
    });

    it("GivenThePrsFixTasksAreUsedUp_WhenDone_ThenTheCapRulesFollowAndNoneStarts", async () => {
      await firstFix({ output: output("fixed"), branch, headSha: sha("b") });
      reviewFailed(sha("b"));
      await completed();
      await report((await fixes())[1]!, STOPPED);

      await close();
      await tick();
      expect(await fixes()).toHaveLength(2);
      expect((await ticket()).needsYouReason).toMatchObject({ kind: "system", cause: "fix_cap" });
      expect(await comments("runs again on the same commit")).toEqual([]);
    });

    it("GivenTheExtraFixFailedForThePlatformToo_WhenItsFixIsDone_ThenAndyIsSentToThePr", async () => {
      await firstFix(STOPPED);
      const earlier = await close();
      await tick();
      const [, second] = await fixes();
      await report(second!, STOPPED);
      expect((await openFix()).key).not.toBe(earlier.key);

      // The earlier fix's event again, while the ticket waits on the new one: nothing yet.
      await platformFixes.closed(earlier);
      expect((await ticket()).needsAttention).toBe(false);

      const { key } = await openFix();
      const closed = await close();
      await platformFixes.closed(closed);
      await tick();
      await fixer.next(projectId);

      expect(await fixes()).toHaveLength(2);
      const row = await ticket();
      expect(row).toMatchObject({
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "stalled" },
      });
      expect(CAUSE_RULES.stalled.action).toEqual({ kind: "pr" });
      const told = await comments("so no third one starts on this commit");
      expect(told).toHaveLength(1);
      expect(told[0]!.body).toContain(`platform fix ${key} is Done`);
      expect(told[0]!.body).toContain(`Open PR #${PR}`);
    });

    it("GivenTheSameDoneEventTwice_WhenHandled_ThenOneExtraFixStartsAndOneCommentIsLeft", async () => {
      await firstFix(STOPPED);
      const closed = await close();
      await platformFixes.closed(closed);
      await tick();
      await platformFixes.closed(closed);
      await tick();
      const [, second] = await fixes();
      await report(second!, { output: output("not_fixed", NOTHING_POSTED) });
      await platformFixes.closed(closed);
      await tick();

      expect(await fixes()).toHaveLength(2);
      expect(await comments("runs again on the same commit")).toHaveLength(1);
      expect((await ticket()).needsYouReason).toMatchObject({ kind: "task_failed", step: "fix" });
    });

    it("GivenQueuingTheFixThrows_WhenDone_ThenItsTicketIsFlaggedAndTheOthersStillStart", async () => {
      await firstFix(STOPPED);
      const other = await readyTicket("Other", ["apps/web/other.ts"]);
      const build = await runs.start(projectId, other.id, "build");
      await report(build, { status: "failed", executorError: TOO_BIG });
      const { key } = await openFix();
      expect((await tracker.getTicket(projectId, other.id))!.blockedBy).toEqual([key]);

      vi.spyOn(queue, "scheduleCheck").mockRejectedValueOnce(new Error("queue down"));
      await close();

      const row = await ticket();
      expect(row.needsYouReason).toMatchObject({ kind: "system", cause: "stalled" });
      expect((row.needsYouReason as { note: string }).note).toContain("queue down");
      const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
      expect(logged.some((l) => l.includes('"ERROR"') && l.includes("queue down"))).toBe(true);
      const restarted = (await store.listForTicket(projectId, other.id)).filter(
        (r) => r.step === "build",
      );
      expect(restarted).toHaveLength(2);
    });

    it("GivenFlaggingOneTicketThrows_WhenDone_ThenTheOthersStillStart", async () => {
      await firstFix(STOPPED);
      const other = await readyTicket("Other", ["apps/web/other.ts"]);
      await report(await runs.start(projectId, other.id, "build"), {
        status: "failed",
        executorError: TOO_BIG,
      });
      const add = tracker.addComment.bind(tracker);
      vi.spyOn(tracker, "addComment").mockImplementation(async (...args) => {
        if (args[1] === ticketId) throw new Error("store down");
        return add(...args);
      });
      await close();
      expect(await store.listForTicket(projectId, other.id)).toHaveLength(2);
    });

    it("GivenAutoBuildOn_WhenThePlatformFixIsCancelled_ThenTheFixRunsAgainOnceIn24Hours", async () => {
      await tracker.updateProject(projectId, { autoBuild: true });
      await firstFix(STOPPED);
      const cancelled = await close("cancelled");
      await tick();
      const [, second] = await fixes();
      expect(second!.fixRun).toMatchObject({ headSha: sha("a") });
      expect(await comments(`Platform fix ${cancelled.key} was cancelled: its fix`)).toHaveLength(
        1,
      );
      expect((await ticket()).blockedBy).toEqual([]);

      await report(second!, STOPPED);
      await close("cancelled");
      await tick();
      expect(await fixes()).toHaveLength(2);
      expect((await ticket()).needsYouReason).toMatchObject({ cause: "platform_restart" });
    });

    it.each([
      ["was closed without merging", { state: "closed" as const }, true],
      // The new commit's own checks, and the merge's own move, take the ticket on.
      ["has a new commit", { headSha: sha("b") }, false],
      ["merged", { state: "merged" as const }, false],
    ])(
      "GivenAPrThat%s_WhenThePlatformFixIsCancelled_ThenItIsHandedBackOnlyIfNothingElseActs",
      async (_, moved, handedBack) => {
        await tracker.updateProject(projectId, { autoBuild: true });
        await firstFix(STOPPED);
        Object.assign(host.pullRequests.get(PR)!.pullRequest, moved);
        const { key } = await close("cancelled");
        await tick();

        expect(await fixes()).toHaveLength(1);
        const row = await ticket();
        expect(row).toMatchObject({ blockedBy: [], needsAttention: handedBack });
        const told = await comments(`platform fix ${key} was cancelled`);
        expect(told).toHaveLength(handedBack ? 1 : 0);
        if (handedBack) expect(row.needsYouReason).toMatchObject({ cause: "platform_restart" });
      },
    );

    it("GivenAutoBuildOff_WhenThePlatformFixIsCancelled_ThenTheTicketIsHandedBack", async () => {
      await firstFix(STOPPED);
      await close("cancelled");
      expect(await tick()).toBe(0);
      expect(await fixes()).toHaveLength(1);
      expect((await ticket()).needsYouReason).toMatchObject({ cause: "platform_restart" });
    });

    it("GivenAFixAfterAStoppedUpdateFromMain_WhenDone_ThenItsOwnRulesStay", async () => {
      const first = await firstFix(STOPPED);
      const fixRun = { ...first.fixRun!, afterSync: "sync-1" };
      await store.update(first.id, { fixRun }, ["failed"]);
      await close();
      expect(await tick()).toBe(0);
      expect(await fixes()).toHaveLength(1);
      expect((await ticket()).needsAttention).toBe(false);
    });
  });
});
