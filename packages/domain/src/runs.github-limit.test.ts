import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type RunHandle,
  type RunRequest,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubLimited, gitHubLimitedUntil } from "./errors";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/** AI-917: a start while GitHub's API limit for the App is used up waits for the reset. */
const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-13T16:58:16.000Z");
const RESET = new Date("2026-12-13T17:00:26.000Z");
const ANDY = "user:uid-1";

/** GitHub's own answer once the installation's hourly calls are used up. */
const limitError = () =>
  Object.assign(new Error("API rate limit exceeded for installation ID 178370834."), {
    status: 403,
    response: {
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(RESET.getTime() / 1000),
      },
    },
  });

class LimitedExecutor extends WorkflowExecutor {
  limited = true;
  override async start(req: RunRequest): Promise<RunHandle> {
    if (this.limited) throw limitError();
    return super.start(req);
  }
}

describe("RunService and GitHub's API limit (AI-917)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let queue: InMemoryWatchdogQueue;
  let executor: LimitedExecutor;
  let service: RunService;
  let projectId: string;
  let clock: Date;

  const ready = async (title: string) => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
      },
      "andy",
    );
    return tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = NOW;
    tracker = new InMemoryWorkTracker(() => clock);
    runs = new InMemoryRunStore(() => clock);
    queue = new InMemoryWatchdogQueue();
    executor = new LimitedExecutor(new InMemoryCodeHost([REPO]));
    service = new RunService(tracker, runs, executor, () => clock, queue);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 2 });
  });

  it("GivenGitHubRefusesTheDispatch_WhenAndyStartsABuild_ThenItQueuesSaysWhenAndRetriesAfterTheReset", async () => {
    const t = await ready("AI-915");

    const outcome = await service.requestOrQueue(projectId, t.id, "build", ANDY);

    expect(outcome.run).toBeNull();
    expect(outcome.queued?.message).toBe(
      "Queued: GitHub's API limit is used up, so the build task starts after it resets at 17:00 UTC",
    );
    expect((await tracker.getTicket(projectId, t.id))?.queuedStep).toBe("build");
    expect([...queue.queued.values()]).toEqual([
      { kind: "github_limit", at: "2026-12-13T17:00:56.000Z" },
    ]);
    const events = await tracker.listEvents(projectId, t.id);
    expect(JSON.stringify(events.at(-1))).toContain("GitHub's API limit is used up");
  });

  it("GivenTheLimitIsKnown_WhenAndyStarts_ThenNoTaskIsCreatedAndItQueues", async () => {
    service.setGitHubLimit(() => RESET);
    const t = await ready("AI-915");

    const outcome = await service.requestOrQueue(projectId, t.id, "build", ANDY);

    expect(outcome.queued?.step).toBe("build");
    expect(await runs.listActive(projectId)).toEqual([]);
    expect(await runs.listForTicket(projectId, t.id)).toEqual([]);
  });

  it("GivenAQueuedStart_WhenDispatchRunsBeforeTheReset_ThenItStaysQueued_AndAfterTheResetItStarts", async () => {
    const t = await ready("AI-915");
    await service.requestOrQueue(projectId, t.id, "build", ANDY);

    expect(await service.startQueued(projectId)).toBeNull();
    const waiting = await tracker.getTicket(projectId, t.id);
    expect(waiting?.queuedStep).toBe("build");
    expect(waiting?.needsAttention).toBe(false);

    executor.limited = false;
    clock = new Date(RESET.getTime() + 30_000);
    const run = await service.startQueued(projectId);

    expect(run).toMatchObject({ step: "build", ticketId: t.id });
    expect((await tracker.getTicket(projectId, t.id))?.queuedStep).toBeNull();
  });

  it("GivenAnAutomaticStart_WhenGitHubRefuses_ThenItThrowsGitHubLimitedAndFlagsNothing", async () => {
    const t = await ready("AI-915");

    await expect(service.start(projectId, t.id, "build")).rejects.toBeInstanceOf(GitHubLimited);

    expect((await tracker.getTicket(projectId, t.id))?.needsAttention).toBe(false);
  });

  it("GivenATaskFailedAndItsRetryMeetsTheLimit_WhenTheWatchdogEndsIt_ThenTheRetryQueuesUnflagged", async () => {
    executor.limited = false;
    const t = await ready("AI-915");
    const run = await service.start(projectId, t.id, "build");
    clock = new Date(Date.parse(run.deadline!) + 1_000);
    const until = new Date(clock.getTime() + 10 * 60_000);
    service.setGitHubLimit(() => until);

    expect(await service.checkDeadline(run.id)).toBe("waiting");

    const after = await tracker.getTicket(projectId, t.id);
    expect(after).toMatchObject({ queuedStep: "build", needsAttention: false });
    expect([...queue.queued.values()]).toContainEqual({
      kind: "github_limit",
      at: new Date(until.getTime() + 30_000).toISOString(),
    });
  });
});

describe("gitHubLimitedUntil (AI-917)", () => {
  it("GivenGitHubsLimitAnswer_ThenItsReset", () => {
    expect(gitHubLimitedUntil(limitError(), NOW)).toEqual(RESET);
  });

  it("GivenASecondaryLimitWithRetryAfter_ThenThatLong", () => {
    const err = { status: 403, response: { headers: { "retry-after": "60" } } };
    expect(gitHubLimitedUntil(err, NOW)).toEqual(new Date(NOW.getTime() + 60_000));
  });

  it("GivenOnlyTheMessage_ThenAMinute", () => {
    expect(gitHubLimitedUntil(new Error("API rate limit exceeded for installation"), NOW)).toEqual(
      new Date(NOW.getTime() + 60_000),
    );
  });

  it("GivenAnyOther403_ThenNull", () => {
    expect(gitHubLimitedUntil({ status: 403, message: "Resource not accessible" }, NOW)).toBeNull();
    expect(gitHubLimitedUntil(new Error("boom"), NOW)).toBeNull();
  });

  it("GivenAResetFarAhead_ThenCappedAtAnHour", () => {
    const err = {
      status: 403,
      response: { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9999999999" } },
    };
    expect(gitHubLimitedUntil(err, NOW)).toEqual(new Date(NOW.getTime() + 61 * 60_000));
  });
});
