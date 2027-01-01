import { watchdogQueueContract } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { CloudTasksWatchdogQueue, type TaskCreator } from "./watchdog-queue";

const QUEUE = "projects/p/locations/us-central1/queues/run-watchdog";
const PUBLIC_URL = "https://ai.example.com";
const INVOKER = "tasks-invoker@p.iam.gserviceaccount.com";

/** Stands in for Cloud Tasks: rejects a second task with the same name, as the API does. */
class FakeCloudTasks implements TaskCreator {
  readonly tasks: Parameters<TaskCreator["createTask"]>[0][] = [];
  async createTask(request: Parameters<TaskCreator["createTask"]>[0]): Promise<unknown> {
    if (this.tasks.some((t) => t.task.name === request.task.name)) {
      throw Object.assign(new Error("6 ALREADY_EXISTS"), { code: 6 });
    }
    this.tasks.push(request);
    return [request.task];
  }
}

const make = (client: TaskCreator) =>
  new CloudTasksWatchdogQueue({
    queue: QUEUE,
    publicUrl: PUBLIC_URL,
    invokerEmail: INVOKER,
    client,
  });

watchdogQueueContract("cloud-tasks (fake client)", async () => make(new FakeCloudTasks()));

describe("CloudTasksWatchdogQueue", () => {
  it("GivenARun_WhenScheduled_ThenANamedTaskPostsToTheWatchdogAtTheDeadlineWithTheInvokersToken", async () => {
    const client = new FakeCloudTasks();
    await make(client).schedule({ runId: "abc", at: "2026-11-04T12:45:00.000Z" });
    expect(client.tasks).toEqual([
      {
        parent: QUEUE,
        task: {
          name: `${QUEUE}/tasks/abc`,
          scheduleTime: { seconds: Date.parse("2026-11-04T12:45:00.000Z") / 1000 },
          dispatchDeadline: { seconds: 60 },
          httpRequest: {
            url: `${PUBLIC_URL}/runs/abc/watchdog`,
            httpMethod: "POST",
            oidcToken: { serviceAccountEmail: INVOKER, audience: PUBLIC_URL },
          },
        },
      },
    ]);
  });

  it("GivenAVerifyingCheck_WhenScheduled_ThenANamedTaskPostsToTheTicketsCheck", async () => {
    const client = new FakeCloudTasks();
    await make(client).scheduleCheck({
      kind: "verifying",
      projectId: "ai",
      ticketId: "t1",
      at: "2026-11-04T12:45:00.000Z",
    });
    const seconds = Date.parse("2026-11-04T12:45:00.000Z") / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [
        `${QUEUE}/tasks/verifying-t1-${seconds}`,
        `${PUBLIC_URL}/projects/ai/tickets/t1/verifying-check`,
      ],
    ]);
  });

  // AI-1495: a run dispatched again gets a second deadline check; its first took the run's name.
  it("GivenARunsRunnerAndNewDeadlineChecks_WhenScheduled_ThenEachPostsToItsRoute", async () => {
    const client = new FakeCloudTasks();
    const queue = make(client);
    const at = "2026-11-04T12:45:00.000Z";
    await queue.schedule({ runId: "abc", at });
    await queue.scheduleCheck({ kind: "runner", runId: "abc", at });
    await queue.scheduleCheck({ kind: "run_deadline", runId: "abc", at });
    const seconds = Date.parse(at) / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [`${QUEUE}/tasks/abc`, `${PUBLIC_URL}/runs/abc/watchdog`],
      [`${QUEUE}/tasks/runner-abc-${seconds / 60}`, `${PUBLIC_URL}/runs/abc/runner-check`],
      [`${QUEUE}/tasks/run-deadline-abc-${seconds}`, `${PUBLIC_URL}/runs/abc/watchdog`],
    ]);
  });

  it("GivenAReleaseCheck_WhenScheduled_ThenANamedTaskPostsToTheRequestsCheck", async () => {
    const client = new FakeCloudTasks();
    await make(client).scheduleCheck({
      kind: "release",
      projectId: "ai",
      requestId: "r1",
      at: "2026-11-04T12:45:00.000Z",
    });
    const seconds = Date.parse("2026-11-04T12:45:00.000Z") / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [
        `${QUEUE}/tasks/release-r1-${seconds}`,
        `${PUBLIC_URL}/projects/ai/release-requests/r1/check`,
      ],
    ]);
  });

  // AI-1512: the hourly pass, then one task per project, each named by the hour it is for.
  it("GivenTheHourlyRepairs_WhenScheduledTwice_ThenOneNamedTaskEachPostsToItsRoute", async () => {
    const client = new FakeCloudTasks();
    const queue = make(client);
    const at = "2026-12-20T02:00:00.000Z";
    await queue.scheduleCheck({ kind: "repair_pass", at });
    await queue.scheduleCheck({ kind: "repair_project", projectId: "ai", at });
    await queue.scheduleCheck({ kind: "repair_project", projectId: "web", at });
    // Another time in the same hour is the same repair.
    const later = "2026-12-20T02:59:59.000Z";
    expect(await queue.scheduleCheck({ kind: "repair_project", projectId: "ai", at: later })).toBe(
      "duplicate",
    );
    const seconds = Date.parse(at) / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [`${QUEUE}/tasks/repair-pass-${seconds}`, `${PUBLIC_URL}/repairs/hourly-pass`],
      [`${QUEUE}/tasks/repair-project-ai-${seconds}`, `${PUBLIC_URL}/projects/ai/repair`],
      [`${QUEUE}/tasks/repair-project-web-${seconds}`, `${PUBLIC_URL}/projects/web/repair`],
    ]);
  });

  it("GivenAProjectsOpenPrPass_WhenScheduledTwiceInAMinute_ThenOneNamedTaskPostsToTheProjectsPass", async () => {
    const client = new FakeCloudTasks();
    const queue = make(client);
    await queue.scheduleCheck({
      kind: "open_pr_project",
      projectId: "ai",
      at: "2026-12-20T02:01:00.000Z",
    });
    const second = await queue.scheduleCheck({
      kind: "open_pr_project",
      projectId: "ai",
      at: "2026-12-20T02:01:30.000Z",
    });
    const minute = Date.parse("2026-12-20T02:01:00.000Z") / 60_000;
    expect(second).toBe("duplicate");
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [`${QUEUE}/tasks/open-pr-project-ai-${minute}`, `${PUBLIC_URL}/projects/ai/open-pr-pass`],
    ]);
  });

  // AI-1578: one per project and second, so each merge of a batch queues its own.
  it("GivenAMergeBatchCheck_WhenScheduled_ThenANamedTaskPostsToTheProjectsCheck", async () => {
    const client = new FakeCloudTasks();
    const at = "2027-01-01T12:05:00.000Z";
    await make(client).scheduleCheck({ kind: "merge_batch", projectId: "ai", at });
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [
        `${QUEUE}/tasks/merge-batch-ai-${Date.parse(at) / 1000}`,
        `${PUBLIC_URL}/projects/ai/merge-batch`,
      ],
    ]);
  });

  it("GivenAnAutopilotDraftCheck_WhenScheduled_ThenANamedTaskPostsToTheEpicsCheck", async () => {
    const client = new FakeCloudTasks();
    await make(client).scheduleCheck({
      kind: "autopilot_draft",
      projectId: "ai",
      epicId: "e1",
      at: "2026-11-04T18:00:00.000Z",
    });
    const seconds = Date.parse("2026-11-04T18:00:00.000Z") / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [
        `${QUEUE}/tasks/autopilot-draft-e1-${seconds}`,
        `${PUBLIC_URL}/projects/ai/epics/e1/autopilot-check`,
      ],
    ]);
  });

  it("GivenAQueuedBreakdownApproval_WhenScheduled_ThenANamedTaskPostsToTheEpicsApproveFinish", async () => {
    const client = new FakeCloudTasks();
    await make(client).scheduleCheck({
      kind: "breakdown_approve",
      projectId: "ai",
      epicId: "e1",
      at: "2026-12-20T10:00:00.000Z",
    });
    const seconds = Date.parse("2026-12-20T10:00:00.000Z") / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [
        `${QUEUE}/tasks/breakdown-approve-e1-${seconds}`,
        `${PUBLIC_URL}/projects/ai/epics/e1/approve-finish`,
      ],
    ]);
  });

  it("GivenAQueuedPlanChangeApproval_WhenScheduled_ThenANamedTaskPostsToTheProjectsApproveFinish", async () => {
    const client = new FakeCloudTasks();
    await make(client).scheduleCheck({
      kind: "plan_approve",
      projectId: "ai",
      at: "2026-12-20T10:00:00.000Z",
    });
    const seconds = Date.parse("2026-12-20T10:00:00.000Z") / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [
        `${QUEUE}/tasks/plan-approve-ai-${seconds}`,
        `${PUBLIC_URL}/projects/ai/plan-change/approve-finish`,
      ],
    ]);
  });

  it("GivenAUsersActionsFollowUps_WhenScheduled_ThenNamedTasksPostToTheirFinishRoutes", async () => {
    const client = new FakeCloudTasks();
    const queue = make(client);
    const at = "2026-12-22T10:00:01.000Z";
    await queue.scheduleCheck({ kind: "baseline", projectId: "ai", at });
    await queue.scheduleCheck({
      kind: "held_accept",
      projectId: "ai",
      ticketId: "t1",
      at,
    });
    await queue.scheduleCheck({
      kind: "ticket_closed",
      projectId: "ai",
      ticketId: "t1",
      wakeOwn: false,
      at,
    });
    const seconds = Date.parse(at) / 1000;
    expect(client.tasks.map((t) => [t.task.name, t.task.httpRequest.url])).toEqual([
      [`${QUEUE}/tasks/baseline-ai-${seconds}`, `${PUBLIC_URL}/projects/ai/baseline`],
      [
        `${QUEUE}/tasks/held-accept-t1-${seconds}`,
        `${PUBLIC_URL}/projects/ai/tickets/t1/held-accept`,
      ],
      [
        `${QUEUE}/tasks/ticket-closed-t1-${seconds}`,
        `${PUBLIC_URL}/projects/ai/tickets/t1/closed/others`,
      ],
    ]);
  });

  it("GivenCloudTasksFails_WhenScheduled_ThenTheErrorSurfaces", async () => {
    const queue = make({
      createTask: async () => {
        throw Object.assign(new Error("7 PERMISSION_DENIED"), { code: 7 });
      },
    });
    await expect(queue.schedule({ runId: "abc", at: "2026-11-04T12:45:00.000Z" })).rejects.toThrow(
      "PERMISSION_DENIED",
    );
  });
});
