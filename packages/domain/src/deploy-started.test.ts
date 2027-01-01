import {
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type CodeHostEvent,
  type NewTicket,
  type Project,
  type PullRequest,
  type Ticket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_START_MS, DeployStartCheck } from "./deploy-started";
import { PullRequestTickets } from "./pull-requests";
import { TicketService } from "./tickets";
import { VERIFY_STARTED_PREFIX } from "./verify-history";
import { VERIFYING_NEEDS_YOU_MS, VerifyingChecks } from "./verifying";

const story: NewTicket = {
  type: "feature",
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
};

const merged: Extract<CodeHostEvent, { kind: "pull_request" }> = {
  kind: "pull_request",
  deliveryId: "d-1",
  projectId: "ai",
  repo: "albernhagen/andy-intelligence",
  action: "closed",
  receivedAt: "2026-11-04T12:00:00.000Z",
  pullRequest: {
    number: 70,
    state: "merged",
    draft: false,
    title: "AI-1: something",
    bodyFirstLine: "",
    fromFork: false,
    intoDefaultBranch: true,
    headRef: "AI-1/something",
    headSha: "abc",
    baseRef: "main",
    url: "https://github.com/albernhagen/andy-intelligence/pull/70",
  } satisfies PullRequest,
};

describe("a merge that started no deploy (AI-1516)", () => {
  const FILE = "deploy-prod.yml";
  const sha = (c: string) => c.repeat(40);
  let tracker: InMemoryWorkTracker;
  let queue: InMemoryWatchdogQueue;
  let service: TicketService;
  let checks: VerifyingChecks;
  let prs: PullRequestTickets;
  let project: Project;
  let clock: number;
  /** What GitHub answers per merge commit; a commit not listed has no run. */
  let runs: Map<string, boolean | null | Error>;
  const hasWorkflowRun = vi.fn(async (_repo: string, _workflow: string, commit: string) => {
    const answer = runs.get(commit) ?? (runs.has(commit) ? null : false);
    if (answer instanceof Error) throw answer;
    return answer;
  });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    hasWorkflowRun.mockClear();
    runs = new Map();
    clock = Date.parse("2026-12-31T12:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    queue = new InMemoryWatchdogQueue();
    checks = new VerifyingChecks(tracker, queue, now).checkDeployStartsWith(
      new DeployStartCheck(tracker, { hasWorkflowRun }, () => service, now),
    );
    service = new TicketService(tracker, null, null, now, null, undefined, (t) =>
      t.stage === "verifying" ? checks.entered(t) : Promise.resolve(),
    );
    prs = new PullRequestTickets(service, tracker);
    project = await tracker.createProject({ name: "MEDI", key: "AI", repos: [merged.repo] });
    await setKind("own-workflow");
  });

  async function setKind(deployKind: Project["deployKind"]) {
    project = await tracker.updateProject(project.id, { deployKind, deployWorkflow: FILE });
  }
  const merge = (mergeSha: string, number = 70) =>
    prs.apply({ ...merged, pullRequest: { ...merged.pullRequest, number, mergeSha } }, project);
  async function mergedTicket(): Promise<Ticket> {
    const t = await service.create(project.id, story, "andy");
    await service.move(project.id, t.id, "ready_for_review", "andy", { force: true });
    await merge(sha("1"));
    return t;
  }
  const reload = async (t: Ticket) => (await tracker.getTicket(project.id, t.id))!;
  /** Delivers every check due `ms` after the merge; their outcomes. */
  async function deliver(ms: number) {
    clock = Date.parse("2026-12-31T12:00:00.000Z") + ms;
    const outcomes = [];
    for (const c of queue.takeDue(new Date(clock))) {
      if (c.kind === "verifying") outcomes.push(await checks.check(c.projectId, c.ticketId));
    }
    return outcomes;
  }

  it("GivenNoRunForTheMerge_WhenChecked_ThenDoneUnflaggedWithACommentSayingSo", async () => {
    const t = await mergedTicket();
    expect(await deliver(DEPLOY_START_MS)).toEqual(["no_deploy"]);
    expect(hasWorkflowRun.mock.calls).toEqual([[merged.repo, FILE, sha("1")]]);
    expect(await reload(t)).toMatchObject({
      stage: "done",
      needsAttention: false,
      verification: null,
    });
    const comment = (await tracker.listEvents(project.id, t.id)).findLast(
      (e) => e.kind === "comment",
    );
    expect(comment?.body).toContain("This merge started no deploy");
    expect(comment?.body).toContain(FILE);
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["left"]);
  });

  it("GivenARunForTheMerge_WhenChecked_ThenItWaitsAndTheTwoHourCheckStillFlagsIt", async () => {
    const t = await mergedTicket();
    runs.set(sha("1"), true); // running, finished or cancelled for a newer one: a run is a run
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["flagged"]);
    expect(hasWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["fails", new Error("API rate limit")],
    ["doesn't know the workflow", null],
  ])("GivenGitHub %s, WhenChecked, ThenItStaysAndTheTwoHourCheckDecides", async (_w, answer) => {
    const t = await mergedTicket();
    runs.set(sha("1"), answer);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploy_unknown"]);
    expect(await reload(t)).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(await deliver(VERIFYING_NEEDS_YOU_MS)).toEqual(["flagged"]);
  });

  it("GivenASecondMergeOfTheTicketThatDeploys_WhenChecked_ThenItWaitsForThatDeploy", async () => {
    const t = await mergedTicket();
    clock += 60_000;
    await merge(sha("2"), 71);
    runs.set(sha("2"), true);
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect((await reload(t)).stage).toBe("verifying");
  });

  it("GivenAPostDeployCheckHasTheTicket_WhenChecked_ThenItIsLeftToTheVerdict", async () => {
    const t = await mergedTicket();
    await tracker.addComment(
      project.id,
      t.id,
      `${VERIFY_STARTED_PREFIX} on prod (abc1234), agent task r1.`,
      "system",
    );
    expect(await deliver(DEPLOY_START_MS)).toEqual(["deploying"]);
    expect(hasWorkflowRun).not.toHaveBeenCalled();
  });

  it("GivenAMoveByHand_WhenChecked_ThenGitHubIsNotAskedAndItStays", async () => {
    const t = await service.create(project.id, story, "andy");
    await service.move(project.id, t.id, "ready_for_review", "andy", { force: true });
    await service.move(project.id, t.id, "verifying", "andy");
    expect(await deliver(DEPLOY_START_MS)).toEqual(["superseded"]);
    expect((await reload(t)).stage).toBe("verifying");
    expect(hasWorkflowRun).not.toHaveBeenCalled();
  });

  it("GivenACloudRunProject_WhenItsPullRequestMerges_ThenOnlyTheTwoHourCheckIsQueued", async () => {
    await setKind("cloud-run");
    const t = await mergedTicket();
    expect(queue.queued.size).toBe(1);
    expect(await deliver(DEPLOY_START_MS)).toEqual([]);
    expect(await checks.check(project.id, t.id)).toBe("superseded");
    expect(hasWorkflowRun).not.toHaveBeenCalled();
  });
});
