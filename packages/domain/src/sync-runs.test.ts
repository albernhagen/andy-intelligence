import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ACTIVE_RUNS_GLOBAL, MAX_ACTIVE_RUNS_QUOTA_UNKNOWN } from "./dispatch-caps";
import { RunService, checkSync, type RunResult } from "./runs";
import {
  MAX_SESSION_LINK_READS_PER_TICK,
  MAX_SYNC_PRS_PER_TICK,
  isSyncBranch,
  MAX_SYNC_RUNS_PER_PR_PER_DAY,
  SyncRuns,
  maySync,
  ofSessionPr,
  syncsStoppedOn,
  pullRequestNumber,
  syncPendingFor,
  syncsInLastDay,
} from "./sync-runs";
import { syncWaiting } from "./status-line";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
/** A distinct head per update: more are needed than there are single hex digits. */
const headNumber = (i: number) => i.toString(16).padStart(40, "0");
const HOUR_MS = 60 * 60 * 1000;

const syncOutput = (outcome: "synced" | "conflict_unresolved" | "checks_failed") => ({
  outcome,
  summary: outcome === "synced" ? "Resolved a.ts." : "Both sides change the same rule.",
  conflictFiles: ["packages/domain/src/a.ts"],
  reason: outcome === "synced" ? "" : "The PR and main change the gate's order differently.",
  verification: [{ command: "pnpm test", passed: outcome !== "checks_failed", output: "ok" }],
});

describe("maySync", () => {
  const counts = { globalActive: 0, quotaLevel: "ok" as const, syncsToday: 0, ticketBusy: false };
  const project = { paused: false, buildEnabled: true };

  it("GivenEachCap_WhenAsked_ThenItNamesTheFirstThatStopsTheStart", () => {
    expect(maySync(project, counts)).toBe("start");
    expect(maySync({ ...project, buildEnabled: false }, counts)).toBe("builds_off");
    expect(maySync({ ...project, paused: true }, counts)).toBe("paused");
    expect(maySync(project, { ...counts, globalActive: MAX_ACTIVE_RUNS_GLOBAL })).toBe(
      "global_cap",
    );
    expect(maySync(project, { ...counts, quotaLevel: "pause" })).toBe("quota_reserve");
    expect(maySync(project, { ...counts, quotaLevel: "unknown" })).toBe("start");
    expect(maySync(project, { ...counts, quotaLevel: "warn" })).toBe("start");
    expect(maySync(project, { ...counts, quotaLevel: "warn", globalActive: 1 })).toBe("quota_warn");
    expect(maySync(project, { ...counts, syncsToday: MAX_SYNC_RUNS_PER_PR_PER_DAY })).toBe(
      "daily_cap",
    );
    expect(maySync(project, { ...counts, ticketBusy: true })).toBe("ticket_busy");
  });

  it("GivenAStopWithNoTime_WhenAsked_ThenSyncsStayStopped", () => {
    const stopped = {
      step: "sync",
      endedAt: null,
      createdAt: null,
      syncRun: { pullRequest: "u", headSha: sha("a"), outcome: "checks_failed" },
    } as unknown as Run;
    const at = new Date("2026-12-10T00:00:00.000Z");
    expect(syncsStoppedOn([stopped], ofSessionPr("u"), sha("a"), at)).toBe(true);
    expect(syncsStoppedOn([stopped], ofSessionPr("u"), sha("b"), at)).toBe(false);
    expect(syncsStoppedOn([stopped], ofSessionPr("other"), sha("a"), at)).toBe(false);
  });

  it("GivenPullRequestUrls_WhenParsed_ThenOnlyTheNumberAtTheEndCounts", () => {
    expect(pullRequestNumber("https://github.com/a/b/pull/42")).toBe(42);
    expect(pullRequestNumber("https://github.com/a/b/pull/42/files")).toBeNull();
    expect(pullRequestNumber(undefined)).toBeNull();
  });
});

describe("SyncRuns", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let quota: InMemoryQuotaStore;
  let sync: SyncRuns;
  let projectId: string;
  const clock = () => now;

  /** A ticket whose build run opened PR #`n` on `agent/<KEY>/<run>`, head `head`. */
  async function agentPr(n: number, head: string) {
    const ticket = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: `Ticket ${n}`,
        body: "Andy can't see it.",
        acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
        size: "S",
        sizeReason: "small",
      },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    const run = await runs.start(projectId, ticket.id, "build");
    await runs.context(run.id, run.executor!);
    const url = `${REPO.url}/pull/${n}`;
    const branch = `agent/${ticket.key}/${run.id}`;
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "done",
      output: buildOutput,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      branch,
      pullRequest: url,
    });
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft: false,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: head,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, build: (await store.get(run.id))! };
  }

  /** AI-715: a ticket a Claude session works on, with its PR #`n` on `branch` linked, no build run. */
  async function sessionPr(
    n: number,
    head: string,
    { branch = "claude/project-thread-x", draft = false, stage = "ready_for_review" } = {},
  ) {
    const ticket = await tracker.createTicket(projectId, { title: `Session ${n}` }, "andy");
    for (const to of ["ready", "in_progress", "ready_for_review"] as const) {
      await tracker.updateTicket(
        projectId,
        ticket.id,
        { stage: { to, forced: true, reason: null } },
        "andy",
      );
      if (to === stage) break;
    }
    const url = `${REPO.url}/pull/${n}`;
    await tracker.linkPullRequest(
      projectId,
      ticket.id,
      { number: n, url, state: "open" },
      "system",
    );
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: branch,
        headSha: head,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, url };
  }

  const syncRunsOf = async (ticketId: string) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === "sync");

  async function reportSync(run: Run, result: Partial<RunResult>) {
    await runs.context(run.id, run.executor!);
    return runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      ...result,
    });
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-11-10T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    quota = new InMemoryQuotaStore();
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    sync = new SyncRuns(tracker, store, runs, host, clock, quota);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  it("GivenAPrBehindMainWithoutAConflict_WhenMainMoves_ThenNoSyncRunStarts", async () => {
    // AI-607 (ADR-0222): behind is fine; only a conflict GitHub reports wants a sync.
    const behind = await agentPr(40, sha("a"));
    host.behindDefault.add(sha("a"));

    await sync.defaultBranchMoved(projectId);

    expect(await syncRunsOf(behind.ticket.id)).toEqual([]);
  });

  it("GivenAConflictGitHubHasNotComputed_WhenMainMoves_ThenBehindMainStartsASyncAndCurrentDoesNot", async () => {
    // AI-607: unknown after the host's re-reads falls back to the compare, so none is missed.
    const behind = await agentPr(40, sha("a"));
    const current = await agentPr(41, sha("b"));
    host.conflictsUnknown.add(sha("a"));
    host.conflictsUnknown.add(sha("b"));
    host.behindDefault.add(sha("a"));

    await sync.defaultBranchMoved(projectId);

    expect(await syncRunsOf(behind.ticket.id)).toHaveLength(1);
    expect(await syncRunsOf(current.ticket.id)).toEqual([]);
  });

  it("GivenOneConflictingAndOneCleanPr_WhenMainMoves_ThenOneSyncRunStartsForTheConflictingOneOnly", async () => {
    const stale = await agentPr(40, sha("a"));
    const current = await agentPr(41, sha("b"));
    host.conflictsWithDefault.add(sha("a"));

    await sync.defaultBranchMoved(projectId);

    const [run] = await syncRunsOf(stale.ticket.id);
    expect(run).toMatchObject({
      step: "sync",
      status: "queued",
      syncRun: {
        buildRunId: stale.build.id,
        number: 40,
        branch: stale.build.branch,
        headSha: sha("a"),
        outcome: null,
      },
    });
    expect(await syncRunsOf(current.ticket.id)).toEqual([]);
    expect((await store.get(stale.build.id))!.prSync?.pendingSince).toBeNull();
    const context = await runs.context(run!.id, run!.executor!);
    expect(context).toMatchObject({
      step: "sync",
      branch: stale.build.branch,
      sync: { pullRequest: 40, headSha: sha("a") },
    });
    expect(context.prompt).toContain("update-from-main step");
    // AI-670: the project sets no check commands, so the default pnpm checks.
    expect(context.checks).toContain("pnpm run --if-present test");
    expect(context.prompt).toContain("- `pnpm run --if-present test`");
    const [inFlight] = await runs.inFlight(projectId);
    expect(inFlight).toMatchObject({
      step: "sync",
      branch: stale.build.branch,
      pullRequest: `${REPO.url}/pull/40`,
    });
  });

  it("GivenASyncInFlight_WhenMainMovesAgain_ThenTheNewerPushCoalescesAndRunsOnceItEnds", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    await sync.defaultBranchMoved(projectId);
    const [first, ...more] = await syncRunsOf(pr.ticket.id);
    expect(more).toEqual([]);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({ waiting: "ticket_busy" });
    expect(syncPendingFor((await store.get(pr.build.id))!, [first!], now)).toBe(true);

    // The sync pushes a merge that still lacks the newest main: the queued sync starts.
    host.pullRequests.get(40)!.pullRequest.headSha = sha("c");
    host.conflictsWithDefault.add(sha("c"));
    await reportSync(first!, {
      output: syncOutput("synced"),
      branch: pr.build.branch,
      headSha: sha("c"),
      toolingFiles: ["package.json"],
    });
    expect((await store.get(first!.id))!.toolingFiles).toEqual(["package.json"]);
    const said = (await tracker.listEvents(projectId, pr.ticket.id)).at(-1)!.body ?? "";
    expect(said).toContain("tooling or dependency files");
    await sync.next(projectId);
    const all = await syncRunsOf(pr.ticket.id);
    expect(all).toHaveLength(2);
    expect(all.find((r) => r.id === first!.id)!.syncRun).toMatchObject({
      outcome: "synced",
      pushedSha: sha("c"),
    });
  });

  it("GivenAPendingSyncWhoseHeadCaughtUp_WhenNext_ThenItIsDroppedWithoutARun", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await tracker.updateProject(projectId, { paused: true });
    await sync.defaultBranchMoved(projectId);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({ waiting: "paused" });

    host.conflictsWithDefault.delete(sha("a"));
    await tracker.updateProject(projectId, { paused: false });
    await sync.next(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toEqual([]);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({
      pendingSince: null,
      waiting: null,
    });
  });

  it("GivenAConflictTheAgentCouldntResolve_WhenReported_ThenNeedsYouAndNoSyncUntilTheHeadChanges", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    const [run] = await syncRunsOf(pr.ticket.id);
    await reportSync(run!, { output: syncOutput("conflict_unresolved") });

    const ticket = (await tracker.getTicket(projectId, pr.ticket.id))!;
    expect(ticket.needsAttention).toBe(true);
    const comments = (await tracker.listEvents(projectId, pr.ticket.id)).filter(
      (e) => e.kind === "comment",
    );
    expect(comments.at(-1)!.body).toMatch(/Needs you.*conflict.*packages\/domain\/src\/a\.ts/s);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({ stoppedHeadSha: sha("a") });
    // AI-715: the flag's action opens the PR, not a restart that can't help.
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason).toMatchObject({
      kind: "system",
      cause: "sync_stopped",
      note: expect.stringMatching(/^Update from main stopped on PR #40 \(a conflict/),
    });
    expect((await store.get(run!.id))!.syncRun).toMatchObject({
      outcome: "conflict_unresolved",
      conflictFiles: ["packages/domain/src/a.ts"],
    });

    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);

    // Andy pushes to the branch: a new head, still behind main, syncs again.
    host.pullRequests.get(40)!.pullRequest.headSha = sha("d");
    host.conflictsWithDefault.add(sha("d"));
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2);
  });

  it("GivenAConflictAfterAMergedPr_WhenTheTaskCantResolveIt_ThenNeedsYouNamesTheFilesAndThatPr", async () => {
    // AI-853: the commits main has that the PR lacks name the merged PR the conflict came from.
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    host.commitRanges.set(`${sha("a")}...main`, {
      status: "diverged",
      commits: {
        items: [
          { sha: sha("b"), title: "AI-10: Older change (#90)" },
          { sha: sha("c"), title: "AI-11: Rename the queue store (#91)" },
          { sha: sha("e"), title: "Direct push without a PR" },
        ],
        complete: true,
      },
    });
    await sync.defaultBranchMoved(projectId);
    const [run] = await syncRunsOf(pr.ticket.id);
    expect(run!.syncRun?.mergedPr).toEqual({ number: 91, title: "AI-11: Rename the queue store" });

    await reportSync(run!, { output: syncOutput("conflict_unresolved") });

    const reason = (await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason;
    expect(reason).toMatchObject({ cause: "sync_stopped" });
    const note = reason?.kind === "system" ? reason.note : "";
    expect(note).toContain("Files: packages/domain/src/a.ts.");
    expect(note).toContain("PR #91: AI-11: Rename the queue store.");
    const comments = (await tracker.listEvents(projectId, pr.ticket.id)).filter(
      (e) => e.kind === "comment",
    );
    expect(comments.at(-1)!.body).toContain("PR #91: AI-11: Rename the queue store");
  });

  it("GivenARangeTooLongOrUnknown_WhenASyncStarts_ThenNoMergedPrIsNamed", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    host.commitRanges.set(`${sha("a")}...main`, {
      status: "diverged",
      commits: { items: [{ sha: sha("b"), title: "AI-10: Older (#90)" }], complete: false },
    });
    await sync.defaultBranchMoved(projectId);
    const [run] = await syncRunsOf(pr.ticket.id);
    expect(run!.syncRun?.mergedPr ?? null).toBeNull();
  });

  it("GivenAStoppedAgentPrStillConflicting_When24HoursPass_ThenOneMoreSyncThenNone", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    const [first] = await syncRunsOf(pr.ticket.id);
    await reportSync(first!, { output: syncOutput("checks_failed") });

    now = new Date(now.getTime() + 23 * HOUR_MS);
    await sync.next(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);

    // ADR-0280: a day after the stop, the same head gets one more update from main.
    now = new Date(now.getTime() + 2 * HOUR_MS);
    await sync.next(projectId);
    const retried = await syncRunsOf(pr.ticket.id);
    expect(retried).toHaveLength(2);
    expect(retried[0]!.syncRun).toMatchObject({ headSha: sha("a"), buildRunId: pr.build.id });

    // The retry stops too: that head is done for good.
    await reportSync(retried[0]!, { output: syncOutput("conflict_unresolved") });
    now = new Date(now.getTime() + 72 * HOUR_MS);
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2);
  });

  it("GivenChecksFailedAfterTheMerge_WhenReported_ThenTheHeadStopsAndAFixTaskStartsInsteadOfAFlag", async () => {
    // AI-1365: the second route before Andy: one fix task with the failing checks.
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    const [run] = await syncRunsOf(pr.ticket.id);
    await reportSync(run!, { output: syncOutput("checks_failed") });
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(false);
    expect((await store.get(pr.build.id))!.prSync?.stoppedHeadSha).toBe(sha("a"));
    const fixes = (await store.listForTicket(projectId, pr.ticket.id)).filter(
      (r) => r.step === "fix",
    );
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.fixRun).toMatchObject({ headSha: sha("a"), afterSync: run!.id });
  });

  it("GivenAStoppedAgentPrThatNoLongerConflicts_WhenATickReadsIt_ThenTheFlagClears", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    const [run] = await syncRunsOf(pr.ticket.id);
    await reportSync(run!, { output: syncOutput("conflict_unresolved") });

    // Stopped and still conflicting: the flag stays.
    await sync.defaultBranchMoved(projectId);
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(true);

    host.conflictsWithDefault.delete(sha("a"));
    await sync.defaultBranchMoved(projectId);
    expect((await tracker.getTicket(projectId, pr.ticket.id))!).toMatchObject({
      needsAttention: false,
      needsYouReason: null,
    });
  });

  it("GivenAStopWithManyFiles_WhenReported_ThenTheNoteNamesFiveAndCutsTheRest", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    const [run] = await syncRunsOf(pr.ticket.id);
    const files = ["a", "b", "c", "d", "e", "f", "g"].map((f) => `${f}.ts`);
    await reportSync(run!, {
      output: { ...syncOutput("conflict_unresolved"), conflictFiles: files },
    });
    const reason = (await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason;
    expect(reason).toMatchObject({
      note: expect.stringMatching(/Files: a\.ts, b\.ts, c\.ts, d\.ts, e\.ts, …\.$/),
    });
  });

  it("GivenADaysUpdatesUsed_WhenMainMovesAgain_ThenItWaitsTheFirstDayAndAndyIsToldOnceTheSecond", async () => {
    const pr = await agentPr(40, sha("a"));
    for (let i = 0; i < 2 * MAX_SYNC_RUNS_PER_PR_PER_DAY; i++) {
      if (i === MAX_SYNC_RUNS_PER_PR_PER_DAY) {
        // AI-1460: the first day at the cap waits, unflagged: the next update starts on its own.
        host.pullRequests.get(40)!.pullRequest.headSha = sha("1");
        host.conflictsWithDefault.add(sha("1"));
        await sync.defaultBranchMoved(projectId);
        expect((await store.get(pr.build.id))!.prSync).toMatchObject({
          waiting: "daily_cap",
          capFlaggedDay: null,
        });
        expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(false);
        now = new Date(now.getTime() + 24 * 3_600_000);
      }
      const head = headNumber(i);
      host.pullRequests.get(40)!.pullRequest.headSha = head;
      host.conflictsWithDefault.add(head);
      await sync.defaultBranchMoved(projectId);
      const run = (await syncRunsOf(pr.ticket.id)).find((r) => r.status === "queued")!;
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(i + 1);
      await reportSync(run, { alreadyCurrent: true });
    }
    host.pullRequests.get(40)!.pullRequest.headSha = sha("e");
    host.conflictsWithDefault.add(sha("e"));
    await sync.defaultBranchMoved(projectId);
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2 * MAX_SYNC_RUNS_PER_PR_PER_DAY);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({
      waiting: "daily_cap",
      capFlaggedDay: "2026-11-11",
    });
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(true);
    const capped = (await tracker.listEvents(projectId, pr.ticket.id)).filter((e) =>
      e.body?.includes("update-from-main tasks in 24 hours"),
    );
    expect(capped).toHaveLength(1);

    // 24 hours later the cap lifts: the update starts again without Andy, and the flag goes (AI-866).
    now = new Date(now.getTime() + 24 * 3_600_000 + 1);
    await sync.next(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2 * MAX_SYNC_RUNS_PER_PR_PER_DAY + 1);
    expect(await tracker.getTicket(projectId, pr.ticket.id)).toMatchObject({
      needsAttention: false,
      needsYouReason: null,
    });
    const reset = (await tracker.listEvents(projectId, pr.ticket.id)).filter((e) =>
      e.body?.includes("cap on updates from main reset"),
    );
    expect(reset).toHaveLength(1);
  });

  describe("session PRs (AI-715)", () => {
    it("GivenMoreAgentPrsThanTheTickCap_WhenMainMoves_ThenAConflictingSessionPrStillGetsItsUpdate", async () => {
      // AI-1491: up to 50 agent PRs may wait for Andy; they must not use up the session PRs' reads.
      for (let i = 0; i < MAX_SYNC_PRS_PER_TICK + 5; i++) await agentPr(100 + i, sha("b"));
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));

      await sync.defaultBranchMoved(projectId);

      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
    });

    it("GivenAConflictingSessionPr_WhenMainMoves_ThenAnUpdateFromMainStartsOnItsBranch", async () => {
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));

      await sync.defaultBranchMoved(projectId);

      const [run] = await syncRunsOf(pr.ticket.id);
      expect(run).toMatchObject({
        step: "sync",
        status: "queued",
        syncRun: {
          buildRunId: null,
          pullRequest: pr.url,
          number: 50,
          branch: "claude/project-thread-x",
          headSha: sha("a"),
        },
      });
    });

    it("GivenAnOwnerTicketInBacklog_WhenItsSessionPrConflicts_ThenUpdateOwnedPrStartsItOnce", async () => {
      // AI-730: the owner ticket of a session PR no ticket named sits in Backlog.
      const owner = await tracker.createTicket(projectId, { title: "Unowned PR #60: x" }, "system");
      const pr = (await sessionPr(60, sha("a"))).url;
      const project = (await tracker.getProject(projectId))!;
      const read = (await host.getPullRequest(REPO.fullName, 60))!;
      host.conflictsWithDefault.add(sha("a"));
      const started = await sync.updateOwnedPr(project, owner, { ...read, conflicts: true });
      expect(started).toMatchObject({ step: "sync", syncRun: { pullRequest: pr, number: 60 } });
      // A second start while it runs is refused (the ticket is busy); drafts and bot branches never.
      expect(await sync.updateOwnedPr(project, owner, read)).toBeNull();
      expect(await sync.updateOwnedPr(project, owner, { ...read, draft: true })).toBeNull();
      expect(
        await sync.updateOwnedPr(project, owner, { ...read, headRef: "dependabot/npm/x" }),
      ).toBeNull();
      expect(await sync.updateOwnedPr({ ...project, paused: true }, owner, read)).toBeNull();
    });

    it("GivenAQueuedSessionPrsConflict_WhenTheQueueAsks_ThenOneTaskStartsAndARunningOneCounts", async () => {
      // AI-853: the merge queue's conflict goes to one update-from-main task, not straight to Andy.
      const { ticket } = await sessionPr(61, sha("a"));
      const project = (await tracker.getProject(projectId))!;
      const read = (await host.getPullRequest(REPO.fullName, 61))!;
      const queued = now.toISOString();
      expect(await sync.resolveQueuedConflict(project, ticket, read, queued)).toBe(true);
      expect(await syncRunsOf(ticket.id)).toHaveLength(1);
      // Asked again while it runs: still resolving, and no second task.
      expect(await sync.resolveQueuedConflict(project, ticket, read, queued)).toBe(true);
      expect(await syncRunsOf(ticket.id)).toHaveLength(1);
      // No task can run on a branch off the list: the queue hands it to Andy.
      const other = await sessionPr(62, sha("b"), { branch: "feature/x" });
      const odd = (await host.getPullRequest(REPO.fullName, 62))!;
      expect(await sync.resolveQueuedConflict(project, other.ticket, odd, queued)).toBe(false);
    });

    it("GivenTheTaskRanOnceWhileQueued_WhenANewHeadStillConflicts_ThenNoSecondTaskAndAndyGetsIt", async () => {
      const { ticket } = await sessionPr(63, sha("a"));
      const project = (await tracker.getProject(projectId))!;
      const queued = now.toISOString();
      const first = (await host.getPullRequest(REPO.fullName, 63))!;
      expect(await sync.resolveQueuedConflict(project, ticket, first, queued)).toBe(true);
      const [run] = await syncRunsOf(ticket.id);
      await reportSync(run!, { output: syncOutput("conflict_unresolved") });
      // A new head (a push) that still conflicts: the one try is spent for this queue stay.
      host.pullRequests.get(63)!.pullRequest.headSha = sha("d");
      const again = (await host.getPullRequest(REPO.fullName, 63))!;
      expect(await sync.resolveQueuedConflict(project, ticket, again, queued)).toBe(false);
      expect(await syncRunsOf(ticket.id)).toHaveLength(1);
      // Queued again later (Andy's new ask): it gets its one try.
      now = new Date(now.getTime() + 60_000);
      const later = now.toISOString();
      expect(await sync.resolveQueuedConflict(project, ticket, again, later)).toBe(true);
    });

    it("GivenAQueuedConflictInTheProjectsSecondRepo_WhenTheQueueAsks_ThenNoTaskStartsAndAndyGetsIt", async () => {
      // The task runs on the first repo only: a PR elsewhere never reads the wrong repo's merges.
      const { ticket } = await sessionPr(64, sha("a"));
      const project = { ...(await tracker.getProject(projectId))!, repos: [REPO.fullName, "o/b"] };
      const read = (await host.getPullRequest(REPO.fullName, 64))!;
      const elsewhere = { ...read, url: "https://github.com/o/b/pull/64" };
      const listed = vi.spyOn(host, "listCommitsBetween");
      expect(await sync.resolveQueuedConflict(project, ticket, elsewhere, now.toISOString())).toBe(
        false,
      );
      expect(await syncRunsOf(ticket.id)).toHaveLength(0);
      expect(listed).not.toHaveBeenCalled();
    });

    it("GivenAQueuedConflictsTask_WhenItRunsThenEnds_ThenConflictTaskRunningFollowsIt", async () => {
      const { ticket } = await sessionPr(65, sha("a"));
      const project = (await tracker.getProject(projectId))!;
      const read = (await host.getPullRequest(REPO.fullName, 65))!;
      expect(await sync.conflictTaskRunning(project, ticket, read)).toBe(false);
      expect(await sync.resolveQueuedConflict(project, ticket, read, now.toISOString())).toBe(true);
      expect(await sync.conflictTaskRunning(project, ticket, read)).toBe(true);
      const [run] = await syncRunsOf(ticket.id);
      await reportSync(run!, { output: syncOutput("conflict_unresolved") });
      expect(await sync.conflictTaskRunning(project, ticket, read)).toBe(false);
    });

    it("GivenAKeyBranchSessionPrInProgress_WhenMainMoves_ThenItSyncsToo", async () => {
      const pr = await sessionPr(51, sha("a"), { branch: "AI-9/fix-it", stage: "in_progress" });
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
    });

    it("GivenADraftCleanOrOddBranchSessionPr_WhenMainMoves_ThenNoSyncStarts", async () => {
      const draft = await sessionPr(52, sha("a"), { draft: true });
      const clean = await sessionPr(53, sha("b"));
      const odd = await sessionPr(54, sha("c"), { branch: "release/1" });
      host.conflictsWithDefault.add(sha("a"));
      host.conflictsWithDefault.add(sha("c"));

      await sync.defaultBranchMoved(projectId);

      for (const t of [draft, clean, odd]) expect(await syncRunsOf(t.ticket.id)).toEqual([]);
    });

    it("GivenAStoppedSessionPrStillConflicting_When24HoursPass_ThenOneMoreSyncThenNone", async () => {
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [first] = await syncRunsOf(pr.ticket.id);
      await reportSync(first!, { output: syncOutput("checks_failed") });

      now = new Date(now.getTime() + 23 * HOUR_MS);
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);

      now = new Date(now.getTime() + 2 * HOUR_MS);
      await sync.defaultBranchMoved(projectId);
      const retried = await syncRunsOf(pr.ticket.id);
      expect(retried).toHaveLength(2);
      expect(retried[0]!.syncRun).toMatchObject({ headSha: sha("a"), pullRequest: pr.url });

      await reportSync(retried[0]!, { output: syncOutput("checks_failed") });
      now = new Date(now.getTime() + 72 * HOUR_MS);
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2);
    });

    it("GivenAnUnresolvedConflict_WhenReported_ThenNeedsYouWithThePrAndNoSyncUntilTheHeadChanges", async () => {
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await syncRunsOf(pr.ticket.id);
      await reportSync(run!, { output: syncOutput("conflict_unresolved") });

      const flagged = (await tracker.getTicket(projectId, pr.ticket.id))!;
      expect(flagged.needsAttention).toBe(true);
      expect(flagged.needsYouReason).toMatchObject({
        kind: "system",
        cause: "sync_stopped",
        note: expect.stringMatching(/PR #50 \(a conflict.*packages\/domain\/src\/a\.ts/),
      });
      expect(
        syncsStoppedOn(
          await store.listForTicket(projectId, pr.ticket.id),
          ofSessionPr(pr.url),
          sha("a"),
          now,
        ),
      ).toBe(true);
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);

      host.pullRequests.get(50)!.pullRequest.headSha = sha("d");
      host.conflictsWithDefault.add(sha("d"));
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2);
    });

    it("GivenAStoppedSessionPrMadeCleanByHand_WhenATickReadsIt_ThenTheConflictFlagIsCleared", async () => {
      // AI-786: PR 725 kept showing "conflicts" after its thread merged main by hand.
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await syncRunsOf(pr.ticket.id);
      await reportSync(run!, { output: syncOutput("conflict_unresolved") });
      expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(true);

      // Still conflicting: the flag stays.
      await sync.defaultBranchMoved(projectId);
      expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason).toMatchObject({
        cause: "sync_stopped",
      });

      host.pullRequests.get(50)!.pullRequest.headSha = sha("d");
      await sync.defaultBranchMoved(projectId);
      const cleared = (await tracker.getTicket(projectId, pr.ticket.id))!;
      expect(cleared.needsAttention).toBe(false);
      expect(cleared.needsYouReason).toBeNull();
      const comments = (await tracker.listEvents(projectId, pr.ticket.id)).filter(
        (e) => e.kind === "comment",
      );
      expect(comments.at(-1)!.body).toMatch(/PR #50 no longer conflicts with main/);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
    });

    it("GivenAStoppedSessionPrMadeCleanByAPush_WhenThePushArrives_ThenOneReadClearsTheFlag", async () => {
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await syncRunsOf(pr.ticket.id);
      await reportSync(run!, { output: syncOutput("conflict_unresolved") });
      const project = (await tracker.getProject(projectId))!;
      const event = (await host.getPullRequest(REPO.fullName, 50))!;
      const withKey = { ...event, bodyFirstLine: `https://ai.example/p/ai/t/${pr.ticket.key}` };

      // Still conflicting: kept.
      expect(await sync.prPushed(project, REPO.fullName, withKey)).toBe(false);
      expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(true);

      host.pullRequests.get(50)!.pullRequest.headSha = sha("d");
      const read = vi.spyOn(host, "getPullRequest");
      const flagged = (await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason!;
      expect(await sync.prPushed(project, REPO.fullName, withKey)).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
      expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(false);
      // AI-786 review: a PR that names the ticket's key but isn't its linked PR clears nothing,
      // even a flag whose note names no PR.
      const fields = { needsAttention: true, needsYouReason: { ...flagged, note: "The PR." } };
      await tracker.updateTicket(projectId, pr.ticket.id, { fields }, "system");
      const other = { ...withKey, number: 77, url: `${REPO.url}/pull/77` };
      expect(await sync.prPushed(project, REPO.fullName, other)).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
      const off = { fields: { needsAttention: false } };
      await tracker.updateTicket(projectId, pr.ticket.id, off, "system");
      // An unflagged ticket costs no read.
      expect(await sync.prPushed(project, REPO.fullName, withKey)).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
    });

    it("GivenAFlagWithOpenQuestions_WhenThePrIsClean_ThenTheQuestionsStayTheReason", async () => {
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await syncRunsOf(pr.ticket.id);
      await reportSync(run!, { output: syncOutput("conflict_unresolved") });
      await tracker.askQuestion(projectId, pr.ticket.id, { text: "Keep both rules?" }, "system");
      expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason).toMatchObject({
        cause: "sync_stopped",
      });
      host.pullRequests.get(50)!.pullRequest.headSha = sha("d");
      await sync.defaultBranchMoved(projectId);
      const ticket = (await tracker.getTicket(projectId, pr.ticket.id))!;
      expect(ticket.needsAttention).toBe(true);
      expect(ticket.needsYouReason).toMatchObject({ cause: "questions" });
    });

    it("GivenASyncedMerge_WhenReported_ThenTheRunRecordsThePushToTheSessionBranch", async () => {
      const pr = await sessionPr(50, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      const [run] = await syncRunsOf(pr.ticket.id);
      await reportSync(run!, {
        output: syncOutput("synced"),
        branch: "claude/project-thread-x",
        headSha: sha("e"),
      });
      expect((await store.get(run!.id))!.syncRun).toMatchObject({
        outcome: "synced",
        pushedSha: sha("e"),
      });
    });

    it("GivenADaysUpdatesUsedTwoDaysRunning_WhenMainMovesAgain_ThenNoneStartsAndAndyIsToldOnce", async () => {
      const pr = await sessionPr(50, sha("a"));
      for (let i = 0; i < 2 * MAX_SYNC_RUNS_PER_PR_PER_DAY; i++) {
        if (i === MAX_SYNC_RUNS_PER_PR_PER_DAY) {
          expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(false);
          now = new Date(now.getTime() + 24 * 3_600_000);
        }
        const head = headNumber(i);
        host.pullRequests.get(50)!.pullRequest.headSha = head;
        host.conflictsWithDefault.add(head);
        await sync.defaultBranchMoved(projectId);
        const run = (await syncRunsOf(pr.ticket.id)).find((r) => r.status === "queued")!;
        await reportSync(run, { alreadyCurrent: true });
      }
      host.pullRequests.get(50)!.pullRequest.headSha = sha("e");
      host.conflictsWithDefault.add(sha("e"));
      await sync.defaultBranchMoved(projectId);
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2 * MAX_SYNC_RUNS_PER_PR_PER_DAY);
      const capped = (await tracker.listEvents(projectId, pr.ticket.id)).filter((e) =>
        e.body?.includes("update-from-main tasks in 24 hours"),
      );
      expect(capped).toHaveLength(1);
      expect(capped[0]!.body).toContain(pr.url);
    });

    it("GivenAnAgentPrAndASessionLinkToTheSamePr_WhenMainMoves_ThenOnlyOneSyncStarts", async () => {
      const pr = await agentPr(40, sha("a"));
      await tracker.linkPullRequest(
        projectId,
        pr.ticket.id,
        { number: 40, url: `${REPO.url}/pull/40`, state: "open" },
        "system",
      );
      host.conflictsWithDefault.add(sha("a"));
      await sync.defaultBranchMoved(projectId);
      expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
    });

    it("GivenManyTicketsWithClosedLinks_WhenMainMoves_ThenLinkReadsStayCappedAndTheNewestTicketsAreRead", async () => {
      for (let i = 0; i < MAX_SESSION_LINK_READS_PER_TICK + 10; i++) {
        const t = await sessionPr(100 + i, sha("f"));
        await tracker.linkPullRequest(
          projectId,
          t.ticket.id,
          { number: 100 + i, url: t.url, state: "closed" },
          "system",
        );
      }
      now = new Date(now.getTime() + 60_000);
      const fresh = await sessionPr(60, sha("a"));
      host.conflictsWithDefault.add(sha("a"));
      const spy = vi.spyOn(tracker, "getLatestPullRequest");

      await sync.defaultBranchMoved(projectId);

      expect(spy.mock.calls.length).toBeLessThanOrEqual(MAX_SESSION_LINK_READS_PER_TICK);
      expect(await syncRunsOf(fresh.ticket.id)).toHaveLength(1);
    });

    it("GivenBranchNames_WhenChecked_ThenOnlyListedNamesGitAcceptsMaySync", () => {
      for (const ok of ["agent/AI-3/r1", "claude/thread-x", "AI-3/short-name"]) {
        expect(isSyncBranch(ok)).toBe(true);
      }
      for (const no of ["main", "epic/AI-3", "claude/a..b", "claude/x.lock", "claude/.x", "x/y"]) {
        expect(isSyncBranch(no)).toBe(false);
      }
    });

    it("GivenABranchOffTheList_WhenAStartIsAsked_ThenItIsRefused", async () => {
      const pr = await sessionPr(50, sha("a"));
      await expect(
        runs.startSync(projectId, pr.ticket.id, {
          buildRunId: null,
          pullRequest: pr.url,
          number: 50,
          branch: "release/1",
          headSha: sha("a"),
        }),
      ).rejects.toMatchObject({ code: "invalid_field" });
    });
  });

  it("GivenQuotaAtTheReserve_WhenMainMoves_ThenNoSyncStartsAndTheReasonIsRecorded", async () => {
    await quota.save([
      {
        provider: "claude-sub",
        window: "5h",
        usedPct: 95,
        resetsAt: new Date(now.getTime() + 3_600_000).toISOString(),
        source: "test",
        takenAt: now.toISOString(),
        confidence: "high",
      },
    ]);
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toEqual([]);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({ waiting: "quota_reserve" });
  });

  it("GivenTheGlobalCapReached_WhenMainMoves_ThenNoSyncStartsAndTheReasonIsRecorded", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    const other = (await tracker.createProject({ name: "B", key: "B", repos: [REPO.fullName] })).id;
    for (let i = 0; i < MAX_ACTIVE_RUNS_GLOBAL; i++) {
      await store.create({
        projectId: other,
        ticketId: null,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: "fast",
        deadline: null,
      });
    }
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toEqual([]);
    expect((await store.get(pr.build.id))!.prSync).toMatchObject({ waiting: "global_cap" });
  });

  it("GivenFourTasksInFlightAndOnlyTheWeeklyWindowRead_WhenMainMoves_ThenASyncStillStarts", async () => {
    // AI-1123: a 5-hour window that never reported doesn't hold syncs at the unknown cap of 4.
    runs.setQuota(quota); // the start's own cap check reads the same quota, as in production
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 24,
        resetsAt: new Date(now.getTime() + 3_600_000).toISOString(),
        source: "test",
        takenAt: now.toISOString(),
        confidence: "high",
      },
    ]);
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    const other = (await tracker.createProject({ name: "B", key: "B", repos: [REPO.fullName] })).id;
    for (let i = 0; i < MAX_ACTIVE_RUNS_QUOTA_UNKNOWN; i++) {
      await store.create({
        projectId: other,
        ticketId: null,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: "fast",
        deadline: null,
      });
    }
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
  });

  it("GivenASyncInFlight_WhenTheProjectDialIsOne_ThenABuildStillStarts", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await tracker.updateProject(projectId, { runsAtOnce: 1 });
    await sync.defaultBranchMoved(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
    expect(await runs.activeCounts(projectId)).toEqual({ project: 0, global: 1 });
    const next = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title: "Next",
        body: "b",
        acceptanceCriteria: ["WHEN x THE SYSTEM SHALL y"],
        size: "S",
        sizeReason: "s",
      },
      "andy",
    );
    await tracker.updateTicket(
      projectId,
      next.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    expect((await runs.start(projectId, next.id, "build")).step).toBe("build");
  });

  it("Given25OpenPrsAndThe21stIsCurrent_WhenMainMoves_ThenThoseNotCheckedWaitVisiblyWithoutAVetoAndAreCheckedNext", async () => {
    await tracker.updateProject(projectId, { paused: true });
    const prs: Awaited<ReturnType<typeof agentPr>>[] = [];
    for (let i = 0; i < 25; i++) prs.push(await agentPr(100 + i, sha(i === 20 ? "b" : "a")));
    host.conflictsWithDefault.add(sha("a"));
    const state = async (i: number) => (await store.get(prs[i]!.build.id))!;

    expect(await sync.defaultBranchMoved(projectId)).toBe(true);
    for (let i = 0; i < MAX_SYNC_PRS_PER_TICK; i++) {
      expect((await state(i)).prSync).toMatchObject({ waiting: "paused" });
    }
    // Past the cap: not checked, so no veto (the 21st is current), but the wait is visible.
    for (let i = MAX_SYNC_PRS_PER_TICK; i < 25; i++) {
      const run = await state(i);
      expect(run.prSync).toMatchObject({ waiting: "pr_cap", pendingSince: null });
      expect(syncPendingFor(run, [], now)).toBe(false);
    }

    // Next tick: the unchecked PRs go first; the current one clears, the others queue (paused).
    await sync.next(projectId);
    expect((await state(20)).prSync).toMatchObject({ waiting: null, pendingSince: null });
    for (const i of [21, 22, 23, 24]) {
      const run = await state(i);
      expect(run.prSync).toMatchObject({ waiting: "paused" });
      expect(syncPendingFor(run, [], now)).toBe(true);
    }
  });

  it("GivenBuildsTurnedOffWithASyncQueued_WhenATickRuns_ThenTheReasonIsRecordedShownAndTheVetoDropped", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    await tracker.updateProject(projectId, { paused: true });
    await sync.defaultBranchMoved(projectId);
    expect(syncPendingFor((await store.get(pr.build.id))!, [], now)).toBe(true);

    await tracker.updateProject(projectId, { buildEnabled: false, paused: false });
    await sync.next(projectId);
    const build = (await store.get(pr.build.id))!;
    expect(build.prSync).toMatchObject({ waiting: "builds_off", pendingSince: null });
    expect(syncPendingFor(build, [], now)).toBe(false);
    expect(syncWaiting([build])).toBe("builds are off, so no update-from-main tasks");
    expect(await syncRunsOf(pr.ticket.id)).toEqual([]);

    // Builds back on: the next tick checks it again and starts the sync.
    await tracker.updateProject(projectId, { buildEnabled: true });
    await sync.next(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
  });

  it("GivenTheHostFailsDuringATick_WhenMainMoves_ThenItReportsFailureAndTheNextTickStartsTheSync", async () => {
    const pr = await agentPr(40, sha("a"));
    host.conflictsWithDefault.add(sha("a"));
    const real = host.getPullRequest.bind(host);
    host.getPullRequest = async () => {
      throw new Error("GitHub 502");
    };
    expect(await sync.defaultBranchMoved(projectId)).toBe(false);
    expect(await syncRunsOf(pr.ticket.id)).toEqual([]);
    host.getPullRequest = real;
    await sync.next(projectId);
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(1);
  });

  it("GivenARunEndedWithin24Hours_WhenCounted_ThenOnlyThatPrsSyncRunsThatReachedTheExecutorCount", () => {
    const base = { step: "sync", executor: { repo: "r", ref: "x", externalId: "1" } } as const;
    const at = (h: number) => new Date(Date.parse("2026-11-10T12:00:00Z") - h * 3_600_000);
    const run = (over: object) =>
      ({ ...base, syncRun: { buildRunId: "b1" }, createdAt: at(1).toISOString(), ...over }) as Run;
    const runs = [
      run({}),
      run({ createdAt: at(25).toISOString() }),
      run({ executor: null }),
      run({ syncRun: { buildRunId: "b2" } }),
    ];
    expect(syncsInLastDay(runs, "b1", at(0))).toBe(1);
  });
});

describe("checkSync", () => {
  const run = {
    id: "s1",
    syncRun: {
      buildRunId: "b1",
      pullRequest: "https://github.com/a/b/pull/1",
      number: 1,
      branch: "agent/AI-1/b1",
      headSha: sha("a"),
      outcome: null,
      pushedSha: null,
      conflictFiles: [],
      reason: null,
    },
  } as unknown as Run;
  const result = (over: Partial<RunResult>): RunResult => ({
    status: "succeeded",
    summary: null,
    tokensIn: null,
    tokensOut: null,
    costUsd: null,
    ...over,
  });

  it("GivenSyncedWithoutAPushToItsOwnBranch_WhenChecked_ThenTheRunFails", () => {
    expect(checkSync(run, result({ output: syncOutput("synced") })).error).toMatch(
      /without pushing/,
    );
    expect(
      checkSync(run, result({ output: syncOutput("synced"), branch: "main", headSha: sha("c") }))
        .error,
    ).toMatch(/without pushing/);
    expect(
      checkSync(
        run,
        result({ output: syncOutput("synced"), branch: "agent/AI-1/b1", headSha: sha("c") }),
      ),
    ).toMatchObject({ error: null, record: { outcome: "synced", pushedSha: sha("c") } });
  });

  it("GivenAMalformedResultOrAlreadyCurrent_WhenChecked_ThenRejectedOrRecordedAsSuch", () => {
    expect(checkSync(run, result({ output: { outcome: "merged" } })).error).toMatch(/rejected/);
    expect(checkSync(run, result({ alreadyCurrent: true })).record?.outcome).toBe(
      "already_current",
    );
    // A failed executor can't claim already_current.
    expect(checkSync(run, result({ status: "failed", alreadyCurrent: true })).error).toMatch(
      /rejected/,
    );
  });
});
