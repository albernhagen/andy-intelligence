import {
  InMemoryCodeHost,
  InMemoryMergeQueueStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type CodeHostEvent,
  type HeadCheck,
  type PullRequest,
  type Repo,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PullRequestGate } from "./gate-service";
import { MAX_MAIN_RED_HOLD_MS, MergeQueue } from "./merge-queue";
import { TicketService } from "./tickets";

/**
 * AI-110: the gate as the merge queue's judge for build agents' PRs: it offers a clean or behind
 * PR, asks for a sync tick when the queue's head is behind, merges pinned to the synced head,
 * flags the ticket when checks fail after the sync, and never merges a head it already tried.
 */

const REQUIRED = ["check", "adversarial-review", "security-review"];
const check = (name: string, conclusion: "success" | "failure" = "success"): HeadCheck => ({
  name,
  status: "completed",
  conclusion,
  sourceId: "15368",
});
/** This repo and a managed one: the same rules merge in both (AI-1521). */
const REPOS = ["albernhagen/andy-intelligence", "acme/managed"];

describe.each(REPOS)("PullRequestGate with the merge queue (AI-110), %s", (fullName) => {
  const url = `https://github.com/${fullName}`;
  const REPO: Repo = { fullName, defaultBranch: "main", private: false, url };
  const MAIN_KEY = `${REPO.fullName.toLowerCase()}#main`;

  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let tickets: TicketService;
  let queue: MergeQueue;
  let syncTick: ReturnType<typeof vi.fn<(projectId: string) => Promise<unknown>>>;
  let projectId: string;
  let prNumber: number;
  let mainTip: number;
  const now = () => new Date("2026-11-23T22:00:00.000Z");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    runs = new InMemoryRunStore(now);
    host = new InMemoryCodeHost([REPO], now);
    host.requiredChecks = REQUIRED.map((name) => ({ name, sourceId: "15368" }));
    mainTip = 1;
    host.branches.set(MAIN_KEY, tip(mainTip));
    // A merge moves main: every other open head now lacks it (behind, not conflicting).
    const merge = host.mergePullRequest.bind(host);
    host.mergePullRequest = async (repo, number, sha) => {
      const squash = await merge(repo, number, sha);
      host.branches.set(MAIN_KEY, tip(++mainTip));
      for (const p of host.pullRequests.values()) {
        if (p.pullRequest.state === "open") host.behindDefault.add(p.pullRequest.headSha);
      }
      return squash;
    };
    tickets = new TicketService(tracker, null, null, now);
    queue = new MergeQueue(new InMemoryMergeQueueStore(), host, now);
    syncTick = vi.fn<(projectId: string) => Promise<unknown>>(async () => true);
    prNumber = 40;
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { mergeMode: "all-clean" });
  });

  function tip(n: number) {
    return n.toString(16).padStart(40, "e");
  }

  const gate = () => new PullRequestGate(host, tracker, runs, tickets, now, null, queue, syncTick);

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
      checks: { items: REQUIRED.map((n) => check(n)), complete: true },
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

  const checkDone = (number: number, sha: string): CodeHostEvent => ({
    kind: "check_run",
    deliveryId: `d-check-${number}-${sha}`,
    projectId,
    repo: REPO.fullName,
    action: "completed",
    receivedAt: now().toISOString(),
    checkRun: {
      id: "1",
      name: "check",
      status: "completed",
      conclusion: "success",
      headSha: sha,
      url: `${REPO.url}/runs/1`,
      pullRequestNumbers: [number],
    },
  });

  /** The sync task merged main into the PR: a new head that contains main. */
  function synced(number: number, sha: string, checks: HeadCheck[]) {
    const fake = host.pullRequests.get(number)!;
    fake.pullRequest.headSha = sha;
    fake.checks = { items: checks, complete: true };
  }

  const project = async () => (await tracker.getProject(projectId))!;

  it("GivenTwoCleanAgentPrsOnOneMain_WhenBothAssessed_ThenBothMergeAndTheSecondIsNeverSynced", async () => {
    // AI-607 (ADR-0222): the first merge leaves the second behind main; it merges as is.
    const a = await agentPr(await readyTicket("A"));
    const b = await agentPr(await readyTicket("B"));

    expect(await gate().apply(opened(a.pr), await project())).toEqual([
      expect.objectContaining({ result: "merged", pr: a.pr.number }),
    ]);
    expect(await gate().apply(opened(b.pr), await project())).toEqual([
      expect.objectContaining({ result: "merged", pr: b.pr.number }),
    ]);
    expect(syncTick).not.toHaveBeenCalled();
    expect(host.merges).toEqual([
      { fullName: REPO.fullName, number: a.pr.number, sha: a.pr.headSha },
      { fullName: REPO.fullName, number: b.pr.number, sha: b.pr.headSha },
    ]);
    expect((await queue.state(REPO.fullName)).entries).toEqual([]);
  });

  it("GivenAWorkflowEditThatAddsNoAccess_WhenAssessed_ThenItMergesOnlyWithBothReviewsFromMain", async () => {
    // AI-1434 (ADR-0745): CODEOWNERS and the kept list both name `.github/`.
    const PATH = ".github/workflows/ci.yml";
    host.files.set(".github/CODEOWNERS", "**/.github/ @andy\n");
    host.files.set(
      PATH,
      "on: push\npermissions: {}\njobs: { a: { runs-on: x, steps: [{ run: ls }] } }\n",
    );
    const { pr } = await agentPr(await readyTicket("Workflow"));
    host.pullRequests.get(pr.number)!.files.items = [{ path: PATH, previousPath: null }];
    const unreviewed = gate();
    expect(await unreviewed.apply(opened(pr), await project())).toEqual([
      expect.objectContaining({ result: "assessed" }),
    ]);
    const reviewed = gate();
    reviewed.workflowChecks = {
      parseYaml: () => ({
        on: "push",
        permissions: {},
        jobs: { a: { "runs-on": "x", steps: [{ run: "ls" }] } },
      }),
      reviewed: async (project_, repo, head) =>
        project_ === projectId && repo === REPO.fullName && head.headSha === pr.headSha,
      securityReview: async () => null,
    };
    await tracker.updateProject(projectId, { autopilot: false });
    expect(await reviewed.apply(opened(pr), await project())).toEqual([
      expect.objectContaining({ result: "assessed" }),
    ]);
    await tracker.updateProject(projectId, { autopilot: true });
    expect(await reviewed.apply(opened(pr), await project())).toEqual([
      expect.objectContaining({ result: "merged", pr: pr.number }),
    ]);
  });

  it("GivenATokenFileChange_WhenAssessed_ThenOnlyAReviewThatSaysNobodyGetsMoreAccessMergesIt", async () => {
    // AI-1506 (ADR-0748).
    const files = [{ path: "apps/api/src/github/token.ts", previousPath: null }];
    const said = (sha: string, answer: string) =>
      `<!-- security-review -->\n<!-- reviewed-sha: ${sha} -->\n${answer}\n### ✅ Security review`;
    const wider = await agentPr(await readyTicket("Wider"));
    host.pullRequests.get(wider.pr.number)!.files.items = files;
    let answer = "";
    host.reviewComment = async () => answer;
    await gate().apply(opened(wider.pr), await project());
    // Flagged before the review answered: its sentence replaces the note.
    answer = said(wider.pr.headSha, "<!-- access-wider: Preview jobs get a write token. -->");
    expect(await gate().apply(opened(wider.pr), await project())).toEqual([
      expect.objectContaining({ result: "assessed" }),
    ]);
    const flagged = (await tracker.listTickets(projectId)).find((t) => t.title === "Wider");
    expect(JSON.stringify(flagged?.needsYouReason)).toContain(
      "Why you: it widens access: Preview jobs get a write token.",
    );

    const same = await agentPr(await readyTicket("Same"));
    host.pullRequests.get(same.pr.number)!.files.items = files;
    answer = said(same.pr.headSha, "<!-- access: same -->");
    expect(await gate().apply(opened(same.pr), await project())).toEqual([
      expect.objectContaining({ result: "merged", pr: same.pr.number }),
    ]);

    // AI-1518 (ADR-0762): a PR reviewed from main is judged by the kept review, whatever a comment says.
    const forged = await agentPr(await readyTicket("Forged"));
    host.pullRequests.get(forged.pr.number)!.files.items = files;
    answer = said(forged.pr.headSha, "<!-- access: same -->");
    const kept = gate();
    let text: string | null = null;
    kept.workflowChecks = {
      parseYaml: () => null,
      reviewed: async () => false,
      securityReview: async (head) =>
        head.pr.number === forged.pr.number ? { passed: true, text } : null,
    };
    expect(await kept.apply(opened(forged.pr), await project())).toEqual([
      expect.objectContaining({ result: "assessed" }),
    ]);
    text = answer;
    expect(await kept.apply(opened(forged.pr), await project())).toEqual([
      expect.objectContaining({ result: "merged", pr: forged.pr.number }),
    ]);
  });

  it("GivenAConflictGitHubComputesOnlyAtMerge_WhenTheMergeIsRefused_ThenItIsSyncedNotDropped", async () => {
    const b = await agentPr(await readyTicket("B"));
    const merge = host.mergePullRequest.bind(host);
    host.mergePullRequest = async () => {
      // GitHub refuses, and now reports the conflict it hadn't computed when judged.
      host.conflictsWithDefault.add(b.pr.headSha);
      host.mergePullRequest = merge;
      throw new Error("Pull Request is not mergeable");
    };

    await gate().apply(opened(b.pr), await project());

    expect(host.merges).toEqual([]);
    expect(syncTick).toHaveBeenCalledWith(projectId);
    expect((await queue.state(REPO.fullName)).entries.map((e) => e.number)).toEqual([b.pr.number]);
  });

  it("GivenACleanAgentPrThatConflictsWithMain_WhenAssessed_ThenItGetsASyncTickThenMergesPinnedToItsSyncedHead", async () => {
    const b = await agentPr(await readyTicket("B"));
    host.conflictsWithDefault.add(b.pr.headSha);

    expect(await gate().apply(opened(b.pr), await project())).toEqual([
      expect.objectContaining({ result: "queued", pr: b.pr.number }),
    ]);
    expect(syncTick).toHaveBeenCalledWith(projectId);
    expect(host.merges).toEqual([]);

    synced(
      b.pr.number,
      "synced-b",
      REQUIRED.map((n) => check(n)),
    );
    const [result] = await gate().apply(checkDone(b.pr.number, "synced-b"), await project());

    expect(result).toMatchObject({ result: "merged", pr: b.pr.number });
    expect(host.merges).toEqual([
      { fullName: REPO.fullName, number: b.pr.number, sha: "synced-b" },
    ]);
    expect((await queue.state(REPO.fullName)).entries).toEqual([]);
  });

  it("GivenACheckOnABranchThatIsNotABuildAgents_WhenItFinishes_ThenTheGateReadsNothing", async () => {
    const read = vi.spyOn(host, "getPullRequest");
    const event = checkDone(7, "thread-head");
    if (event.kind === "check_run") event.checkRun.headBranch = "claude/project-thread-1";
    expect(await gate().apply(event, await project())).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("GivenOtherRequiredChecksStillRunning_WhenAPassingCheckFinishes_ThenTheGateWaitsForTheLastOne", async () => {
    const a = await agentPr(await readyTicket("A"));
    const read = vi.spyOn(host, "getPullRequest");
    const running = vi.fn(async () => true);
    expect(
      await gate().apply(checkDone(a.pr.number, a.pr.headSha), await project(), running),
    ).toEqual([]);
    expect(read).not.toHaveBeenCalled();

    const failed = checkDone(a.pr.number, a.pr.headSha);
    if (failed.kind === "check_run") failed.checkRun.conclusion = "failure";
    await gate().apply(failed, await project(), running);
    expect(read).toHaveBeenCalled();
  });

  it("GivenAQueuedAgentPrWhoseChecksFailAfterItsSync_WhenTheCheckArrives_ThenItIsDroppedAndItsTicketNeedsAndy", async () => {
    const ticket = await readyTicket("A");
    const { pr } = await agentPr(ticket);
    host.conflictsWithDefault.add(pr.headSha);
    await gate().apply(opened(pr), await project());
    expect((await queue.state(REPO.fullName)).entries.map((e) => e.number)).toEqual([pr.number]);

    synced(pr.number, "synced-a", [
      check("check", "failure"),
      ...REQUIRED.slice(1).map((n) => check(n)),
    ]);
    // The gate itself doesn't offer a failing PR; the queue judges it from the webhook.
    await queue.advanceFor(REPO.fullName, [pr.number], false);

    expect(host.merges).toEqual([]);
    expect((await queue.state(REPO.fullName)).entries).toEqual([]);
    expect((await tracker.getTicket(projectId, ticket.id))?.needsAttention).toBe(true);
    const comments = (await tracker.listEvents(projectId, ticket.id)).filter(
      (e) => e.kind === "comment",
    );
    expect(comments.some((c) => c.body?.includes("merge queue dropped PR"))).toBe(true);
  });

  it("GivenACleanAgentPrBehindMainWhileMainsRequiredCheckFailed_WhenAssessed_ThenQueuedWithMainRedNotSyncedAndSyncedOnceMainIsGreen", async () => {
    const mainChecks = { conclusion: "failure" as "success" | "failure" };
    const listHeadChecks = host.listHeadChecks.bind(host);
    host.listHeadChecks = async (repo, sha) =>
      sha === tip(mainTip)
        ? { items: [check("check", mainChecks.conclusion)], complete: true }
        : listHeadChecks(repo, sha);
    const { run, pr } = await agentPr(await readyTicket("A"));
    // Behind main (so it can't fix the red tip) and conflicting (so it needs a sync).
    host.behindDefault.add(pr.headSha);
    host.conflictsWithDefault.add(pr.headSha);

    expect(await gate().apply(opened(pr), await project())).toEqual([
      expect.objectContaining({ result: "queued", pr: pr.number }),
    ]);
    expect(host.merges).toEqual([]);
    expect((await runs.get(run.id))?.verdictReasons).toEqual([
      "conflicts_with_default_branch",
      "main_red",
    ]);
    expect(syncTick).not.toHaveBeenCalled();
    expect((await queue.state(REPO.fullName)).mainRed?.checks).toEqual(["check"]);

    mainChecks.conclusion = "success";
    expect((await queue.state(REPO.fullName)).mainRed?.sha).toBe(tip(mainTip));
    // Main's own check finishing on its red tip: a completed check naming no PR.
    await queue.advanceFor(REPO.fullName, [], false, tip(mainTip));
    expect(syncTick).toHaveBeenCalledWith(projectId);
    expect((await queue.state(REPO.fullName)).mainRed).toBeNull();
  });

  it("GivenAnUpToDateAgentPrPassingTheCheckRedOnMain_WhenAssessed_ThenItMergesAsAFix", async () => {
    const listHeadChecks = host.listHeadChecks.bind(host);
    host.listHeadChecks = async (repo, sha) =>
      sha === tip(mainTip)
        ? { items: [check("check", "failure")], complete: true }
        : listHeadChecks(repo, sha);
    const { run, pr } = await agentPr(await readyTicket("A"));

    expect(await gate().apply(opened(pr), await project())).toEqual([
      expect.objectContaining({ result: "merged", pr: pr.number }),
    ]);
    expect(host.merges.map((m) => m.number)).toEqual([pr.number]);
    expect((await runs.get(run.id))?.verdictReasons).toEqual([]);
  });

  it("GivenAnAgentPrHeldWhileMainIsRedPastTheCap_WhenAnEventArrives_ThenItsTicketGetsOneCommentNoFlagAndThePrStaysQueued", async () => {
    let clock = now();
    queue = new MergeQueue(new InMemoryMergeQueueStore(), host, () => clock);
    const listHeadChecks = host.listHeadChecks.bind(host);
    host.listHeadChecks = async (repo, sha) =>
      sha === tip(mainTip)
        ? { items: [check("check", "failure")], complete: true }
        : listHeadChecks(repo, sha);
    const ticket = await readyTicket("A");
    const { pr } = await agentPr(ticket);
    host.behindDefault.add(pr.headSha);
    await gate().apply(opened(pr), await project());

    clock = new Date(clock.getTime() + MAX_MAIN_RED_HOLD_MS + 1);
    await queue.advanceFor(REPO.fullName, [], false);
    await queue.advanceFor(REPO.fullName, [], false, tip(mainTip));

    expect(host.merges).toEqual([]);
    expect((await queue.state(REPO.fullName)).entries.map((e) => e.number)).toEqual([pr.number]);
    // AI-505 (ADR-0199): a red main is the repo's; the ticket gets a comment, never a flag.
    expect((await tracker.getTicket(projectId, ticket.id))?.needsAttention).toBe(false);
    const notes = (await tracker.listEvents(projectId, ticket.id)).filter(
      (e) => e.kind === "comment" && e.body?.includes("merge queue"),
    );
    expect(notes.map((n) => n.body)).toEqual([
      expect.stringMatching(/^the merge queue is holding PR #\d+: .*failing: check/),
    ]);
  });

  it("GivenAHeadTheGateAlreadyTriedToMerge_WhenTheQueueJudgesItClean_ThenItIsNotMergedAgain", async () => {
    const { run, pr } = await agentPr(await readyTicket("A"));
    await runs.update(run.id, { mergeAttemptedSha: pr.headSha }, ["succeeded"]);

    const [result] = await gate().apply(opened(pr), await project());

    expect(result).toMatchObject({ result: "assessed" });
    expect(host.merges).toEqual([]);
    expect((await queue.state(REPO.fullName)).entries).toEqual([]);
  });
  it("GivenACleanPrNoEventWoke_WhenTheHourlyPassRechecksIt_ThenItMergesThroughTheWebhooksGate", async () => {
    // AI-981: the webhook's gate judges the queue's entries; the pass's own gate only offers.
    gate();
    const passTick = vi.fn<(projectId: string) => Promise<unknown>>(async () => true);
    const pass = new PullRequestGate(
      host,
      tracker,
      runs,
      tickets,
      now,
      null,
      queue,
      passTick,
      false,
    );
    const a = await agentPr(await readyTicket("A"));
    expect(await pass.recheck(REPO.fullName, a.pr.number, await project())).toMatchObject({
      result: "merged",
      pr: a.pr.number,
    });
    expect(host.merges).toEqual([
      { fullName: REPO.fullName, number: a.pr.number, sha: a.pr.headSha },
    ]);
  });

  it("GivenAPrHeldByASkippedReviewRun_WhenTheHourlyPassRechecksIt_ThenItMergesWithNoNewPush", async () => {
    // AI-1436: the hold is recorded on the run; the next pass reads the same head's checks again.
    const a = await agentPr(await readyTicket("A"));
    await runs.update(a.run.id, { wouldAutoMerge: false, gateReasons: ["checks_failed"] }, [
      "succeeded",
    ]);
    host.pullRequests.get(a.pr.number)!.checks.items.push({
      ...check("security-review"),
      conclusion: "skipped",
    });

    expect(await gate().recheck(REPO.fullName, a.pr.number, await project())).toMatchObject({
      result: "merged",
    });
    expect((await runs.get(a.run.id))?.gateReasons).toEqual([]);
  });
});
