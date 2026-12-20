import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type CodeHostEvent,
  type HeadCheck,
  type MergeQueueEntry,
  type PullRequest,
  type Repo,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PullRequestGate } from "./gate-service";
import { CiFixRuns } from "./ci-fix-runs";
import type { QueueJudge } from "./merge-queue";
import { MergeQueueWithUpdateFixes, QueueUpdateFixes } from "./queue-update-fixes";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";
import { TicketService } from "./tickets";

/**
 * AI-852: the gate's PRs in the merge queue with `QueueUpdateFixes`: each update from main is
 * counted on the build run, and checks that fail after an update go back to the agent (the fix
 * flow) with a ticket comment instead of a Needs-you flag.
 */

const REPO: Repo = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const REQUIRED = ["check", "adversarial-review", "security-review"];
const check = (name: string, conclusion: "success" | "failure" = "success"): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: "15368",
});
/** The PR's head after the queue merged main into it. */
const SYNCED = "a".repeat(40);
const MAIN_KEY = `${REPO.fullName.toLowerCase()}#main`;
const green = () => REQUIRED.map((n) => check(n));
const red = () => [check("check", "failure"), ...REQUIRED.slice(1).map((n) => check(n))];

describe("QueueUpdateFixes (AI-852)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let tickets: TicketService;
  let queue: MergeQueueWithUpdateFixes;
  let checkCompleted: ReturnType<typeof vi.fn<CiFixRuns["checkCompleted"]>>;
  /** The fix flow the queue hands failed PRs to: the real `CiFixRuns` unless a test swaps it. */
  let fixer: Pick<CiFixRuns, "checkCompleted">;
  let projectId: string;
  let prNumber: number;
  const now = () => new Date("2026-12-20T10:00:00.000Z");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    runs = new InMemoryRunStore(now);
    host = new InMemoryCodeHost([REPO], now);
    host.requiredChecks = REQUIRED.map((name) => ({ name, sourceId: "15368" }));
    host.branches.set(MAIN_KEY, "e".repeat(40));
    tickets = new TicketService(tracker, null, null, now);
    const realFixer = new CiFixRuns(
      tracker,
      runs,
      new RunService(tracker, runs, new WorkflowExecutor(host), now),
      host,
      now,
    );
    checkCompleted = vi.fn<CiFixRuns["checkCompleted"]>((p, c) => realFixer.checkCompleted(p, c));
    fixer = { checkCompleted };
    queue = new MergeQueueWithUpdateFixes(
      new QueueUpdateFixes(tracker, runs, host, {
        checkCompleted: (p, c) => fixer.checkCompleted(p, c),
      }),
      new InMemoryMergeQueueStore(),
      host,
      now,
    );
    prNumber = 40;
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      mergeMode: "all-clean",
      buildEnabled: true,
      runsAtOnce: 4,
    });
    // Registers the gate's judge on the queue, wrapped.
    theGate = new PullRequestGate(host, tracker, runs, tickets, now, null, queue, async () => true);
  });

  let theGate: PullRequestGate;
  const gate = () => theGate;
  const project = async () => (await tracker.getProject(projectId))!;

  async function readyTicket(title: string): Promise<Ticket> {
    const t = await tracker.createTicket(projectId, { type: "feature", title }, "andy");
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
  }

  /** A succeeded build run whose PR into main is open with every check green. */
  async function agentPr(ticket: Ticket): Promise<{ run: Run; pr: PullRequest }> {
    const number = ++prNumber;
    const created = await runs.create({
      projectId,
      ticketId: ticket.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
    });
    const branch = `agent/${ticket.key}/${created.id}`;
    const url = `${REPO.url}/pull/${number}`;
    await runs.update(created.id, { status: "running" }, ["queued"]);
    const run = await runs.update(
      created.id,
      {
        status: "succeeded",
        branch,
        links: { pullRequest: url },
        verification: [{ command: "pnpm test", passed: true, output: "12 passed" }],
      },
      ["running"],
    );
    const pr: PullRequest = {
      number,
      state: "open",
      draft: false,
      title: ticket.title,
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: branch,
      headSha: `head${number}`,
      baseRef: "main",
      url,
      labels: [],
    };
    host.pullRequests.set(number, {
      pullRequest: pr,
      files: { items: [{ path: "apps/web/src/a.tsx", previousPath: null }], complete: true },
      checks: { items: green(), complete: true },
      commits: { items: [], complete: true },
    });
    return { run, pr };
  }

  const opened = (pr: PullRequest): CodeHostEvent => ({
    kind: "pull_request",
    deliveryId: `d-open-${pr.number}`,
    projectId,
    repo: REPO.fullName,
    action: "opened",
    receivedAt: now().toISOString(),
    pullRequest: pr,
  });

  /** The sync task merged main into the PR: a new head with these checks. */
  function synced(number: number, sha: string, checks: HeadCheck[]) {
    const fake = host.pullRequests.get(number)!;
    fake.pullRequest.headSha = sha;
    fake.checks = { items: checks, complete: true };
  }

  async function comments(ticket: Ticket): Promise<string[]> {
    return (await tracker.listEvents(projectId, ticket.id))
      .filter((e) => e.kind === "comment")
      .map((e) => e.body ?? "");
  }

  it("GivenAConflictingAgentPr_WhenTheQueueUpdatesItFromMain_ThenItsBuildRunRecordsTheUpdateCount", async () => {
    const { run, pr } = await agentPr(await readyTicket("A"));
    expect(run.queueUpdates).toBe(0);
    host.conflictsWithDefault.add(pr.headSha);

    await gate().apply(opened(pr), await project());

    expect((await runs.get(run.id))?.queueUpdates).toBe(1);
  });

  it("GivenAQueueUpdate_WhenTheNewHeadsChecksFail_ThenTheFixFlowLooksAtThePrAndAndyIsNotFlagged", async () => {
    const ticket = await readyTicket("A");
    const { pr } = await agentPr(ticket);
    host.conflictsWithDefault.add(pr.headSha);
    await gate().apply(opened(pr), await project());

    synced(pr.number, SYNCED, red());
    await queue.advanceFor(REPO.fullName, [pr.number], false);

    expect(host.merges).toEqual([]);
    expect((await queue.state(REPO.fullName)).entries).toEqual([]);
    expect(checkCompleted).toHaveBeenCalledWith(expect.objectContaining({ id: projectId }), {
      headSha: SYNCED,
      pullRequestNumbers: [pr.number],
      headBranch: pr.headRef,
    });
    const fixes = await runs.listForTicket(projectId, ticket.id, "fix");
    expect(fixes.map((f) => f.fixRun?.headSha)).toEqual([SYNCED]);
    expect((await tracker.getTicket(projectId, ticket.id))?.needsAttention).toBe(false);
    const said = await comments(ticket);
    expect(said.some((c) => c.includes("after 1 update from main"))).toBe(true);
    expect(said.some((c) => c.includes("fix task with the failing checks"))).toBe(true);
    expect(said.some((c) => c.startsWith("Needs you"))).toBe(false);
  });

  it("GivenNoQueueUpdate_WhenAQueuedPrIsDroppedForFailedChecks_ThenAndyIsFlaggedAsBefore", async () => {
    const { pr } = await agentPr(await readyTicket("A"));
    const inner: QueueJudge = {
      judge: vi.fn(async () => ({ state: "failed" as const, headSha: pr.headSha, reasons: ["x"] })),
      merge: vi.fn(),
      requestSync: vi.fn(),
      needsYou: vi.fn(async () => {}),
    };
    const wrapped = new QueueUpdateFixes(tracker, runs, host, { checkCompleted }).wrap(inner);
    const entry = { projectId, number: pr.number, syncs: 0 } as MergeQueueEntry;

    await wrapped.judge(REPO.fullName, entry);
    await wrapped.needsYou(REPO.fullName, entry, "its checks failed", true, "dropped");

    expect(checkCompleted).not.toHaveBeenCalled();
    expect(inner.needsYou).toHaveBeenCalledWith(
      REPO.fullName,
      entry,
      "its checks failed",
      true,
      "dropped",
    );
  });

  /** Queues an agent PR that conflicts; its synced head lands with these checks and is dropped. */
  async function failAfterUpdate(checks: HeadCheck[]): Promise<Ticket> {
    const ticket = await readyTicket("A");
    const { pr } = await agentPr(ticket);
    host.conflictsWithDefault.add(pr.headSha);
    await gate().apply(opened(pr), await project());
    synced(pr.number, SYNCED, checks);
    await queue.advanceFor(REPO.fullName, [pr.number], false);
    expect((await queue.state(REPO.fullName)).entries).toEqual([]);
    return ticket;
  }

  const flagged = async (ticket: Ticket) =>
    (await tracker.getTicket(projectId, ticket.id))?.needsAttention;
  const fixRuns = (ticket: Ticket) => runs.listForTicket(projectId, ticket.id, "fix");

  it("GivenTheFixFlowLookThrows_WhenChecksFailAfterAnUpdate_ThenAndyIsFlaggedAsBefore", async () => {
    checkCompleted.mockRejectedValue(new Error("boom"));
    expect(await flagged(await failAfterUpdate(red()))).toBe(true);
  });

  it("GivenTheFixFlowDoesNothing_WhenChecksFailAfterAnUpdate_ThenAndyIsFlaggedAsBefore", async () => {
    // The real fix flow without a code host returns without a fix, a wait or a flag.
    const runService = new RunService(tracker, runs, new WorkflowExecutor(host), now);
    fixer = new CiFixRuns(tracker, runs, runService, null, now);
    const ticket = await failAfterUpdate(red());

    expect(await fixRuns(ticket)).toEqual([]);
    expect(await flagged(ticket)).toBe(true);
    const said = await comments(ticket);
    expect(said.some((c) => c.includes("fix task with the failing checks"))).toBe(false);
  });

  it("GivenOnlyAReviewCheckFailsWithNoFindingsToRead_WhenTheQueueDropsIt_ThenAndyIsFlagged", async () => {
    const reviewRed = [check("check"), check("adversarial-review", "failure")];
    const ticket = await failAfterUpdate([...reviewRed, check("security-review")]);

    expect(await fixRuns(ticket)).toEqual([]);
    expect(await flagged(ticket)).toBe(true);
  });

  it("GivenBuildsAreOff_WhenChecksFailAfterAnUpdate_ThenTheFixWaitsAndAndyIsNotFlagged", async () => {
    await tracker.updateProject(projectId, { buildEnabled: false });
    const ticket = await failAfterUpdate(red());

    const build = (await runs.listForTicket(projectId, ticket.id, "build"))[0];
    expect(build?.prFix?.wantedHeadSha).toBe(SYNCED);
    expect(await fixRuns(ticket)).toEqual([]);
    expect(await flagged(ticket)).toBe(false);
  });
});
