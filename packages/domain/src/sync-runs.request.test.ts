import { InMemoryCodeHost, InMemoryRunStore, InMemoryWorkTracker, type Run } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

/** AI-658: Andy's "Start an update from main" on a ticket flagged `sync_cap`. */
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

  /** Three syncs ran today and a fourth is wanted: the ticket carries the `sync_cap` flag. */
  async function cappedPr() {
    const pr = await agentPr(60, sha("a"));
    for (const head of ["a", "b", "c"]) {
      host.pullRequests.get(60)!.pullRequest.headSha = sha(head);
      host.conflictsWithDefault.add(sha(head));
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
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(MAX_SYNC_RUNS_PER_PR_PER_DAY);
    expect((await tracker.getTicket(projectId, pr.ticket.id))!.needsYouReason).toMatchObject({
      cause: "sync_cap",
    });

    const started = await sync.requestStart(projectId, pr.ticket.id, "andy");

    expect(started).toMatchObject({ step: "sync" });
    expect(started.syncRun).toMatchObject({ buildRunId: pr.build.id, number: 60 });
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(MAX_SYNC_RUNS_PER_PR_PER_DAY + 1);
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
    expect(await syncRunsOf(pr.ticket.id)).toHaveLength(MAX_SYNC_RUNS_PER_PR_PER_DAY + 1);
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
});
