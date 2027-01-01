import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  MAX_FIX_RUNS_PER_PR,
  type HeadCheck,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFixRuns } from "./ci-fix-runs";
import { SESSION_FIX_AFTER_MS } from "./failed-required-checks";
import { PlatformFixes, isPlatformFix } from "./platform-fixes";
import { RunService } from "./runs";
import { TicketService } from "./tickets";
import { WorkflowExecutor } from "./test-executor";

// AI-1226: fix tasks on a session's PR linked to a ticket, once its checks stay red 2 hours.

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const HOUR = 60 * 60_000;

describe("CiFixRuns on session PRs", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
  let fixer: CiFixRuns;
  let projectId: string;
  let capFlagged: string[];
  const clock = () => now;
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const check = (name: string, conclusion: HeadCheck["conclusion"], finishedAgo: number) =>
    ({
      name,
      status: "completed",
      conclusion,
      sourceId: "15368",
      id: 7,
      completedAt: ago(finishedAgo),
    }) as HeadCheck;
  const red = (finishedAgo: number) => [
    check("ci", "failure", finishedAgo),
    check("e2e", "success", finishedAgo),
  ];

  /** A ticket in review with session PR #`n` on `branch` linked (no build run). */
  async function sessionPr(
    n: number,
    headSha: string,
    {
      branch = "claude/thread-x",
      draft = false,
      fromFork = false,
      intoDefaultBranch = true,
      linked = true,
    } = {},
  ) {
    const ticket = await tracker.createTicket(projectId, { title: `Session ${n}` }, "andy");
    for (const to of ["ready", "in_progress", "ready_for_review"] as const) {
      await tracker.updateTicket(
        projectId,
        ticket.id,
        { stage: { to, forced: true, reason: null } },
        "andy",
      );
    }
    const url = `${REPO.url}/pull/${n}`;
    if (linked) {
      await tracker.linkPullRequest(
        projectId,
        ticket.id,
        { number: n, url, state: "open" },
        "system",
      );
    }
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork,
        intoDefaultBranch,
        headRef: branch,
        headSha,
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return { ticket, url, branch };
  }
  function head(n: number, headSha: string, checks: HeadCheck[]) {
    const pr = host.pullRequests.get(n)!;
    pr.pullRequest.headSha = headSha;
    pr.checks = { items: checks, complete: true };
  }
  const sweep = async () => fixer.sweep((await tracker.getProject(projectId))!);
  const fixRunsOf = async (ticketId: string) =>
    (await store.listForTicket(projectId, ticketId)).filter((r) => r.step === "fix");
  async function finish(run: Run, branch: string, next: string) {
    await runs.context(run.id, run.executor!);
    await runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: null,
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
      output: {
        outcome: "fixed",
        summary: "Fixed it.",
        reason: "",
        verification: [{ command: "pnpm test", passed: true, output: "ok" }],
        replies: [],
      },
      branch,
      headSha: next,
    });
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-24T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    host.requiredChecks = [
      { name: "ci", sourceId: null },
      { name: "e2e", sourceId: null },
    ];
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
    capFlagged = [];
    fixer.onCapFlagged = async (_p, ticketId) => capFlagged.push(ticketId);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  it("GivenALinkedSessionPrRedForTwoHours_WhenTheSweepRuns_ThenOneFixTaskStartsOnItsBranch", async () => {
    const pr = await sessionPr(50, sha("a"));
    head(50, sha("a"), red(SESSION_FIX_AFTER_MS));

    const started = await sweep();

    expect(started).toMatchObject({ step: "fix" });
    const [fix, ...more] = await fixRunsOf(pr.ticket.id);
    expect(more).toEqual([]);
    expect(fix!.fixRun).toMatchObject({
      buildRunId: null,
      pullRequest: pr.url,
      number: 50,
      branch: "claude/thread-x",
      headSha: sha("a"),
      checks: ["ci"],
    });
    expect(fix!.prompt).toContain("checkout of an open pull request's branch");
    expect(fix!.prompt).not.toContain("agent pull request");

    // One per head: the same red head gets no second task once the first ended.
    await finish(fix!, pr.branch, sha("a"));
    now = new Date(now.getTime() + HOUR);
    await sweep();
    expect(await fixRunsOf(pr.ticket.id)).toHaveLength(1);
  });

  // AI-1449: a session's PR stores no wanted fix, so the sweep starts the extra one.
  it("GivenItsFixTaskFailedForThePlatform_WhenThePlatformFixIsDone_ThenTheNextSweepStartsOneMore", async () => {
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock, null, null, host);
    fixer = new CiFixRuns(tracker, store, runs, host, clock, new InMemoryQuotaStore());
    const platform = (await tracker.createProject({ name: "P", key: "P", repos: ["a/p"] })).id;
    const service = new TicketService(tracker, null, async () => {}, clock);
    const platformFixes = new PlatformFixes(tracker, () => service, runs, store, platform, clock);
    runs.setPlatformFixer(platformFixes);
    const pr = await sessionPr(56, sha("a"));
    head(56, sha("a"), red(SESSION_FIX_AFTER_MS));
    const first = (await sweep())!;
    await runs.context(first.id, first.executor!);
    await runs.report(first.id, first.executor!, {
      ...{ status: "failed", summary: null, tokensIn: 1, tokensOut: 1, costUsd: 0 },
      executorError:
        "The publish job failure: the change was not pushed or no PR was opened (The change is 23178325 bytes; the cap is 5242880).",
    });
    now = new Date(now.getTime() + HOUR);
    await sweep();
    expect(await fixRunsOf(pr.ticket.id)).toHaveLength(1);

    const fix = (await tracker.listTickets(platform)).find(isPlatformFix)!;
    const stage = { to: "done" as const, forced: true, reason: null };
    await platformFixes.closed(await tracker.updateTicket(platform, fix.id, { stage }, "system"));
    const events = await tracker.listEvents(projectId, pr.ticket.id);
    expect(events.map((e) => e.body)).toContain(
      `Platform fix ${fix.key} is Done: its fix task on PR #56 runs again on the same commit at the next hourly look at session PRs.`,
    );

    await sweep();
    now = new Date(now.getTime() + HOUR);
    await sweep();
    const fixes = await fixRunsOf(pr.ticket.id);
    expect(fixes).toHaveLength(2);
    expect(fixes[0]!.fixRun).toMatchObject({ headSha: sha("a"), afterNoPush: first.id });
  });

  it("GivenASessionPrRedForLessThanTwoHours_WhenTheSweepRuns_ThenNoFixStartsUntilTwoHoursPass", async () => {
    const pr = await sessionPr(51, sha("a"));
    head(51, sha("a"), red(SESSION_FIX_AFTER_MS - 60_000));

    expect(await sweep()).toBeNull();
    expect(await fixRunsOf(pr.ticket.id)).toEqual([]);

    now = new Date(now.getTime() + 60_000);
    expect(await sweep()).toMatchObject({ step: "fix" });
  });

  it("GivenTheSessionPrHeadMoved_WhenTheSweepRuns_ThenNoFixStartsForTheOldHead", async () => {
    const pr = await sessionPr(52, sha("a"));
    // The old head was red for hours; the thread pushed a new head whose checks failed just now.
    head(52, sha("b"), red(10 * 60_000));
    host.pullRequests.get(52)!.checks = { items: red(10 * 60_000), complete: true };

    expect(await sweep()).toBeNull();
    expect(await fixRunsOf(pr.ticket.id)).toEqual([]);

    now = new Date(now.getTime() + SESSION_FIX_AFTER_MS);
    await sweep();
    expect((await fixRunsOf(pr.ticket.id)).map((r) => r.fixRun!.headSha)).toEqual([sha("b")]);
  });

  it.each([
    ["not linked to a ticket", { linked: false }],
    ["a draft", { draft: true }],
    ["from a fork", { fromFork: true }],
    ["into another branch", { intoDefaultBranch: false }],
    ["on another branch", { branch: "feature/thread-x" }],
    ["on an agent branch with no build run", { branch: "agent/AI-1/run1" }],
  ])("GivenASessionPr%s_WhenTheSweepRuns_ThenNoFixStarts", async (_what, options) => {
    const pr = await sessionPr(53, sha("a"), options);
    head(53, sha("a"), red(3 * HOUR));

    expect(await sweep()).toBeNull();
    expect(await fixRunsOf(pr.ticket.id)).toEqual([]);
  });

  it("GivenGreenChecks_WhenTheSweepRuns_ThenNoFixStarts", async () => {
    const pr = await sessionPr(54, sha("a"));
    head(54, sha("a"), [check("ci", "success", 3 * HOUR), check("e2e", "success", 3 * HOUR)]);

    expect(await sweep()).toBeNull();
    expect(await fixRunsOf(pr.ticket.id)).toEqual([]);
  });

  it("GivenTheSessionPrsFixTasksAreSpent_WhenItsCheckStaysRed_ThenTheTicketIsFlaggedOnceWithNoFreshBuild", async () => {
    const pr = await sessionPr(55, sha("a"));
    const heads = ["a", "b", "c"] as const;
    for (let i = 0; i < MAX_FIX_RUNS_PER_PR; i++) {
      head(55, sha(heads[i]!), red(SESSION_FIX_AFTER_MS));
      await sweep();
      const run = (await fixRunsOf(pr.ticket.id)).find(
        (r) => r.fixRun!.headSha === sha(heads[i]!),
      )!;
      await finish(run, pr.branch, sha(heads[i + 1]!));
    }
    head(55, sha("c"), red(SESSION_FIX_AFTER_MS));

    expect(await sweep()).toBeNull();
    expect(await fixRunsOf(pr.ticket.id)).toHaveLength(MAX_FIX_RUNS_PER_PR);
    const ticket = (await tracker.getTicket(projectId, pr.ticket.id))!;
    expect(ticket.needsAttention).toBe(true);
    expect(ticket.needsYouReason).toMatchObject({ cause: "fix_cap" });
    expect(capFlagged).toEqual([]);
    const flags = async () =>
      (await tracker.listEvents(projectId, pr.ticket.id)).filter((e) =>
        e.body?.startsWith("Needs you:"),
      ).length;
    const before = await flags();

    await sweep();
    expect(await flags()).toBe(before);

    // Andy dismisses the flag while the head stays red: it isn't raised again for this head.
    await tracker.updateTicket(
      projectId,
      pr.ticket.id,
      { fields: { needsAttention: false, needsYouReason: null } },
      "andy",
    );
    now = new Date(now.getTime() + HOUR);
    await sweep();
    expect(await flags()).toBe(before);
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsAttention).toBe(false);
  });

  it("GivenMoreLinkedSessionPrsThanOneSweepReads_WhenTheRedOneIsLeastRecentlyUpdated_ThenALaterSweepStillFixesIt", async () => {
    // The red PR's ticket is last by key and by update time; the five green ones changed later.
    const greens = [];
    for (let n = 60; n < 65; n++) greens.push(await sessionPr(n, sha("a")));
    const redPr = await sessionPr(65, sha("b"));
    head(65, sha("b"), red(3 * HOUR));
    for (const [i, g] of greens.entries()) {
      head(60 + i, sha("a"), [check("ci", "success", HOUR), check("e2e", "success", HOUR)]);
      now = new Date(now.getTime() + 1000);
      const fields = { title: `Session ${60 + i}!` };
      await tracker.updateTicket(projectId, g.ticket.id, { fields }, "andy");
    }
    const tickets = await tracker.listTickets(projectId, { stage: "ready_for_review" });
    const byUpdate = tickets.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    expect(byUpdate.at(-1)!.id).toBe(redPr.ticket.id);

    expect(await sweep()).toBeNull();
    expect(await fixRunsOf(redPr.ticket.id)).toEqual([]);

    expect(await sweep()).toMatchObject({ step: "fix" });
    expect((await fixRunsOf(redPr.ticket.id)).map((r) => r.fixRun!.number)).toEqual([65]);
  });
});
