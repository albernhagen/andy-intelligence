import { InMemoryCodeHost, InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { MAX_SESSION_LINK_READS_PER_TICK, SyncRuns } from "./sync-runs";
import { WorkflowExecutor } from "./test-executor";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);

/** AI-990: owner tickets of unowned PRs sit in Ready for review with open PR links. */
describe("SyncRuns session PR scan with owner tickets", () => {
  let now: Date;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let sync: SyncRuns;
  let projectId: string;
  const clock = () => now;

  /** A ticket titled `title` in Ready for review, linked to its open PR #`n` on `branch`. */
  async function linkedPr(n: number, head: string, branch: string, title: string) {
    const ticket = await tracker.createTicket(projectId, { title }, "system");
    for (const to of ["ready", "in_progress", "ready_for_review"] as const) {
      await tracker.updateTicket(
        projectId,
        ticket.id,
        { stage: { to, forced: true, reason: null } },
        "system",
      );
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
        draft: false,
        title,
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
    return ticket;
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-11-10T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    store = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([REPO], clock);
    const runs = new RunService(tracker, store, new WorkflowExecutor(host), clock);
    sync = new SyncRuns(tracker, store, runs, host, clock);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 4 });
  });

  it("GivenManyNewerBotOwnerTickets_WhenMainMoves_ThenTheyCostNoReadsAndTheSessionOwnersPrSyncs", async () => {
    const session = await linkedPr(
      60,
      sha("a"),
      "claude/project-thread-x",
      "Unowned PR #60: opened by a Claude session",
    );
    host.conflictsWithDefault.add(sha("a"));
    const bots = MAX_SESSION_LINK_READS_PER_TICK + 10;
    for (let n = 100; n < 100 + bots; n++) {
      now = new Date(now.getTime() + 1_000);
      await linkedPr(n, sha("f"), `dependabot/npm/x-${n}`, `Unowned PR #${n}: opened by a bot`);
    }
    const reads = vi.spyOn(host, "getPullRequest");

    await sync.defaultBranchMoved(projectId);

    expect(reads.mock.calls.filter(([, n]) => n >= 100)).toEqual([]);
    const syncs = (await store.listForTicket(projectId, session.id)).filter(
      (r) => r.step === "sync",
    );
    expect(syncs).toHaveLength(1);
  });
});
