import { InMemoryCodeHost, InMemoryRunStore, InMemoryWorkTracker, type Run } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { needsYouAdvice } from "./needs-you-reason";
import { RunService, type RunResult } from "./runs";
import { MAX_SYNC_RUNS_PER_PR_PER_DAY, SyncRuns } from "./sync-runs";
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

/** AI-658: Andy's "Start an update from main" on a ticket flagged `sync_cap`; AI-1496's refusals. */
describe("SyncRuns.requestStart", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let runs: RunService;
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

  /** The session PR below, on a ticket in Ready for review, as the dispatcher finds one. */
  async function sessionPrInReview(n: number) {
    const ticket = await sessionPr(n);
    for (const to of ["ready", "in_progress", "ready_for_review"] as const) {
      const stage = { to, forced: true, reason: null };
      await tracker.updateTicket(projectId, ticket.id, { stage }, "andy");
    }
    return { ticket };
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
    runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    sync = new SyncRuns(tracker, store, runs, host, clock, null);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  /** A full day of syncs ran yesterday and another today, and one more is wanted: flagged `sync_cap`. */
  async function cappedPr() {
    const pr = await agentPr(60, sha("a"));
    for (let i = 0; i < 2 * MAX_SYNC_RUNS_PER_PR_PER_DAY; i++) {
      if (i === MAX_SYNC_RUNS_PER_PR_PER_DAY) now = new Date(now.getTime() + 24 * 3_600_000);
      const head = headNumber(i);
      host.pullRequests.get(60)!.pullRequest.headSha = head;
      host.conflictsWithDefault.add(head);
      await sync.defaultBranchMoved(projectId);
      const run = (await syncRunsOf(pr.ticket.id)).find((r) => r.status === "queued")!;
      await reportSync(run, { alreadyCurrent: true });
    }
    host.pullRequests.get(60)!.pullRequest.headSha = sha("e");
    host.conflictsWithDefault.add(sha("e"));
    await sync.defaultBranchMoved(projectId);
    return pr;
  }

  it("GivenASyncCapFlag_WhenAndyStartsASyncTask_ThenOneStartsPastTheCapAndTheFlagClears", async () => {
    const pr = await cappedPr();
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2 * MAX_SYNC_RUNS_PER_PR_PER_DAY);
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason).toMatchObject({
      cause: "sync_cap",
    });

    const started = await sync.requestStart(projectId, pr.ticket.id, "andy");

    expect(started).toMatchObject({ step: "sync" });
    expect(started.syncRun).toMatchObject({ buildRunId: pr.build.id, number: 60 });
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2 * MAX_SYNC_RUNS_PER_PR_PER_DAY + 1);
    expect(await tracker.getTicket(projectId, pr.ticket.id)).toMatchObject({
      needsAttention: false,
      needsYouReason: null,
    });
  });

  it("GivenASyncInFlight_WhenAndyStartsAnother_ThenItIsRefusedAndSaysOneIsRunning", async () => {
    const pr = await cappedPr();
    await sync.requestStart(projectId, pr.ticket.id, "andy");
    // The first start cleared the flag; a stale second press still names the running task.
    await tracker.updateTicket(
      projectId,
      pr.ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "sync_cap",
            note: "PR #60 capped",
            at: now.toISOString(),
          },
        },
      },
      "system",
    );
    await expect(sync.requestStart(projectId, pr.ticket.id, "andy")).rejects.toThrow(
      /already running/,
    );
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(2 * MAX_SYNC_RUNS_PER_PR_PER_DAY + 1);
  });

  it("GivenTwoPressesAtOnce_WhenBothPassTheInFlightCheck_ThenOnlyOneTaskStarts", async () => {
    const pr = await cappedPr();

    // Both read "nothing running" before either creates its task; `startSync` re-reads after
    // creating, so the older task wins and the other fails before it is sent or spends.
    const results = await Promise.allSettled([
      sync.requestStart(projectId, pr.ticket.id, "andy"),
      sync.requestStart(projectId, pr.ticket.id, "andy"),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect(String(refused?.reason)).toMatch(/already has an agent task in flight/);
    const live = (await syncRunsOf(pr.ticket.id)).filter(
      (r) => r.status === "queued" || r.status === "running",
    );
    expect(live).toHaveLength(1);
  });

  it("GivenATicketNotFlaggedSyncCap_WhenAndyStartsASyncTask_ThenItIsRefused", async () => {
    const pr = await agentPr(61, sha("a"));
    await expect(sync.requestStart(projectId, pr.ticket.id, "andy")).rejects.toThrow(
      /isn't waiting on the update cap/,
    );
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(0);
  });

  it("GivenACallerThatIsNotTheOwner_WhenItStartsASyncTask_ThenItIsForbidden", async () => {
    const pr = await cappedPr();
    await expect(sync.requestStart(projectId, pr.ticket.id, "agent:someone")).rejects.toMatchObject(
      { code: "forbidden" },
    );
  });

  /** A ticket flagged `sync_cap` whose linked PR #`n` is a session branch (no build run). */
  async function sessionPr(
    n: number,
    over: {
      headRef?: string;
      fromFork?: boolean;
      url?: string;
      linkState?: "open" | "closed";
    } = {},
  ) {
    const created = await tracker.createTicket(projectId, { title: `Session ${n}` }, "andy");
    const url = over.url ?? `${REPO.url}/pull/${n}`;
    await tracker.linkPullRequest(
      projectId,
      created.id,
      { number: n, url, state: over.linkState ?? "open", mergeSha: null },
      "system",
    );
    const ticket = await tracker.updateTicket(
      projectId,
      created.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "sync_cap",
            note: `PR #${n} capped`,
            at: now.toISOString(),
          },
        },
      },
      "system",
    );
    host.pullRequests.set(n, {
      pullRequest: {
        number: n,
        state: "open",
        draft: false,
        title: ticket.title,
        bodyFirstLine: "",
        fromFork: over.fromFork ?? false,
        intoDefaultBranch: true,
        headRef: over.headRef ?? "claude/session-branch",
        headSha: sha("a"),
        baseRef: "main",
        url,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return ticket;
  }

  it("GivenASessionPrFlaggedSyncCap_WhenAndyStartsASyncTask_ThenItStartsWithoutABuildRun", async () => {
    const ticket = await sessionPr(70);
    const started = await sync.requestStart(projectId, ticket.id, "andy");
    expect(started.syncRun).toMatchObject({ buildRunId: null, number: 70 });
    expect(await tracker.getTicket(projectId, ticket.id)).toMatchObject({ needsAttention: false });
  });

  it.each([
    ["a fork", { fromFork: true }],
    ["an agent branch with no build run", { headRef: "agent/AI-9/x" }],
    ["another repo", { url: "https://github.com/someone/else/pull/71" }],
    ["a closed link", { linkState: "closed" as const }],
  ])("GivenALinkedPrFrom_%s_WhenAndyStartsASyncTask_ThenItIsRefused", async (_name, over) => {
    const ticket = await sessionPr(71, over);
    await expect(sync.requestStart(projectId, ticket.id, "andy")).rejects.toThrow(/no open PR/);
    expect(await syncRunsOf(ticket.id)).toHaveLength(0);
  });

  it("GivenATicketWithNoPr_WhenAndyStartsASyncTask_ThenItIsRefusedForNoOpenPr", async () => {
    const ticket = await sessionPr(72);
    host.pullRequests.delete(72);
    await expect(sync.requestStart(projectId, ticket.id, "andy")).rejects.toThrow(/no open PR/);
  });

  it("GivenNoCodeHost_WhenAndyStartsASyncTask_ThenItIsRefusedAsUnavailable", async () => {
    const ticket = await sessionPr(73);
    const offline = new SyncRuns(tracker, store, runs, null, clock, null);
    await expect(offline.requestStart(projectId, ticket.id, "andy")).rejects.toThrow(
      /connect GitHub/,
    );
  });

  it("GivenTheFlagClearFails_WhenAndyStartsASyncTask_ThenTheStartedTaskIsStillReturned", async () => {
    const ticket = await sessionPr(74);
    vi.spyOn(tracker, "updateTicket").mockRejectedValueOnce(new Error("tracker down"));
    const started = await sync.requestStart(projectId, ticket.id, "andy");
    expect(started).toMatchObject({ step: "sync" });
    expect(await syncRunsOf(ticket.id)).toHaveLength(1);
  });

  it("GivenNoUpdateStarterIsWired_WhenRunServiceIsAskedForAnUpdate_ThenItIsRefused", async () => {
    await expect(runs.requestUpdate(projectId, "t1", "andy")).rejects.toThrow(/aren't available/);
  });

  it.each(["agent", "session"])(
    "AI-1496: the %s PR's update refused for the workflows permission is tried once a day",
    async (kind) => {
      const { ticket } =
        kind === "agent" ? await agentPr(40, sha("a")) : await sessionPrInReview(40);
      host.conflictsWithDefault.add(sha("a"));
      const refuse = async () => {
        const [latest] = await syncRunsOf(ticket.id);
        await reportSync(latest!, {
          status: "failed",
          executorError:
            "The publish job failure: the change was not pushed or no PR was opened (the GitHub App hasn't accepted workflows write: accept it at https://github.com/settings/installations/1).",
        });
      };
      const flagged = async () => (await tracker.getTicket(projectId, ticket.id))!;
      const tickAfter = async (hours: number) => {
        now = new Date(now.getTime() + hours * 3_600_000);
        await sync.defaultBranchMoved(projectId);
        return (await syncRunsOf(ticket.id)).length;
      };
      await sync.defaultBranchMoved(projectId);
      await refuse();

      expect(needsYouAdvice(await flagged())!.nextStep).toContain("tried again on its own");
      expect(await tickAfter(0)).toBe(1);
      expect(await tickAfter(23)).toBe(1);
      expect(await tickAfter(2)).toBe(2);
      // The new task replaces the refused one's flag; refused again, it waits another day.
      expect((await flagged()).needsAttention).toBe(false);
      await refuse();
      expect((await flagged()).needsAttention).toBe(true);
      expect(await tickAfter(23)).toBe(2);
      expect(await tickAfter(2)).toBe(3);
    },
  );
});
