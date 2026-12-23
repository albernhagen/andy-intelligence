import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import { RunService } from "./runs";
import { needsYouAdvice } from "./needs-you-reason";
import { ticketStatusLine } from "./status-line";
import { WorkflowExecutor } from "./test-executor";

/** AI-899 (ADR-0298): Andy's start at a full slot queues and starts first when one frees. */
const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-13T12:00:00.000Z");
const ANDY = "user:uid-1";

describe("RunService queued starts", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;

  const ready = async (title: string, extra: Partial<NewTicket> = {}) => {
    const t = await tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        ...extra,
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
  const ticket = async (id: string) => (await tracker.getTicket(projectId, id))!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, { buildEnabled: true, runsAtOnce: 1 });
  });

  it("GivenTheDialIsFull_WhenAndyStartsABuild_ThenItQueuesClearsTheFlagAndSaysSo", async () => {
    const busy = await ready("Busy");
    await service.start(projectId, busy.id, "build");
    const t = await ready("Waits");
    await tracker.updateTicket(
      projectId,
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "plan_review",
            note: "A plan waits.",
            at: NOW.toISOString(),
          },
        },
      },
      "system",
    );

    const outcome = await service.requestOrQueue(projectId, t.id, "build", ANDY);

    expect(outcome.run).toBeNull();
    expect(outcome.queued).toMatchObject({
      step: "build",
      at: NOW.toISOString(),
      message: expect.stringContaining("starts when an agent task slot frees"),
    });
    const after = await ticket(t.id);
    expect(after).toMatchObject({
      queuedStep: "build",
      queuedAt: NOW.toISOString(),
      needsAttention: false,
      needsYouReason: null,
    });
    const line = ticketStatusLine(
      after,
      { openQuestions: 0, runs: [], events: [], tickets: [] },
      NOW,
    );
    expect(line).toEqual({
      text: "Queued: the build task starts when an agent task slot frees",
      tone: "running",
    });
  });

  it("GivenAFreeSlot_WhenAndyStarts_ThenItStartsAndNothingQueues", async () => {
    const t = await ready("Now");
    const outcome = await service.requestOrQueue(projectId, t.id, "build", ANDY);
    expect(outcome.queued).toBeNull();
    expect(outcome.run).toMatchObject({ step: "build" });
    expect((await ticket(t.id)).queuedStep).toBeNull();
  });

  it("GivenAnotherRefusal_WhenAndyStarts_ThenItThrowsAndNothingQueues", async () => {
    await tracker.updateProject(projectId, { buildEnabled: false });
    const t = await ready("Off");
    await expect(service.requestOrQueue(projectId, t.id, "build", ANDY)).rejects.toMatchObject({
      code: "not_buildable",
    });
    expect((await ticket(t.id)).queuedStep).toBeNull();
  });

  it("GivenTwoQueuedStarts_WhenASlotFrees_ThenTheOldestStartsFirstAndLeavesTheQueue", async () => {
    const busy = await ready("Busy");
    await service.start(projectId, busy.id, "build");
    const first = await ready("First");
    const second = await ready("Second");
    await service.queueStart(projectId, first.id, "build", ANDY);
    await service.queueStart(projectId, second.id, "build", ANDY);
    await tracker.updateTicket(
      projectId,
      second.id,
      { fields: { queuedAt: "2026-12-13T11:00:00.000Z" } },
      "system",
    );

    expect(await service.startQueued(projectId)).toBeNull();
    await service.cancelForTicket(projectId, busy.id);
    const started = await service.startQueued(projectId);

    expect(started).toMatchObject({ ticketId: second.id, step: "build" });
    expect(await ticket(second.id)).toMatchObject({ queuedStep: null, stage: "in_progress" });
    expect((await ticket(first.id)).queuedStep).toBe("build");
  });

  it("GivenAnUrgentTicketQueuedLast_WhenASlotFrees_ThenItStartsBeforeOlderQueuedStarts", async () => {
    // AI-1151: urgent first, then oldest first.
    const busy = await ready("Busy");
    await service.start(projectId, busy.id, "build");
    const older = await ready("Older");
    const urgent = await ready("Urgent");
    await service.queueStart(projectId, older.id, "build", ANDY);
    await tracker.updateTicket(
      projectId,
      older.id,
      { fields: { queuedAt: "2026-12-13T10:00:00.000Z" } },
      "system",
    );
    await service.queueStart(projectId, urgent.id, "build", ANDY);
    await tracker.updateTicket(projectId, urgent.id, { fields: { urgent: true } }, "andy");

    await service.cancelForTicket(projectId, busy.id);
    expect(await service.startQueued(projectId)).toMatchObject({ ticketId: urgent.id });
    expect((await ticket(older.id)).queuedStep).toBe("build");
  });

  it("GivenAQueuedStartThatCanNoLongerRun_WhenASlotFrees_ThenItLeavesTheQueueAndSaysWhy", async () => {
    const t = await ready("Off later");
    await service.queueStart(projectId, t.id, "build", ANDY);
    await tracker.updateProject(projectId, { buildEnabled: false });

    expect(await service.startQueued(projectId)).toBeNull();

    const after = await ticket(t.id);
    expect(after.queuedStep).toBeNull();
    expect(after.needsYouReason).toMatchObject({
      cause: "start_failed",
      note: expect.stringContaining("builds are off"),
      // AI-868: what refused it is stored, so its action is the builds switch.
      start: { refusedBy: "builds_off", step: "build" },
    });
  });

  it("GivenAConcurrentDispatchStartedIt_WhenThisStartIsRefused_ThenTheQueueClearsWithNoFlag", async () => {
    const t = await ready("Raced");
    await service.queueStart(projectId, t.id, "build", ANDY);
    const original = service.start.bind(service);
    vi.spyOn(service, "start").mockImplementationOnce(async (...args) => {
      // The other dispatch wins between this one's queue read and its start.
      await original(...args);
      throw new DomainError("run_limit", "AI-1 already has an agent task in flight");
    });

    expect(await service.startQueued(projectId)).toBeNull();

    const after = await ticket(t.id);
    expect(after).toMatchObject({ queuedStep: null, needsAttention: false, needsYouReason: null });
  });

  it("GivenAQueuedTicket_WhenItIsCancelled_ThenTheQueueClears", async () => {
    const t = await ready("Gone");
    await service.queueStart(projectId, t.id, "build", ANDY);
    await tracker.updateTicket(
      projectId,
      t.id,
      { stage: { to: "cancelled", forced: false, reason: null } },
      "andy",
    );
    expect(await ticket(t.id)).toMatchObject({ queuedStep: null, queuedAt: null });
  });

  it("GivenAPlanApprovalFlag_WhenAdviceIsRead_ThenTheOldNoteIsNotRepeated", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: {
        kind: "system",
        cause: "plan_review",
        note: "A plan waits for your approval.",
        at: NOW.toISOString(),
      },
    });
    expect(advice?.reason).toBe("");
    expect(advice?.headline).not.toMatch(/waits? for your approval/);
  });
});
