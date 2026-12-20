import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type WorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { syncEpicStages } from "./epic-state";
import { integrateResult } from "./integrator";
import { ticketStatusLine } from "./status-line";
import { WorkflowExecutor } from "./test-executor";

/** AI-857 (ADR-0352): an epic's last merge starts one integrator; a cap queues it for a pass. */
const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const NOW = new Date("2026-12-20T12:00:00.000Z");
const noWait = async () => {};

describe("RunService integrator (AI-857)", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  let runs: InMemoryRunStore;
  let service: RunService;
  let projectId: string;

  const child = async (epicId: string, title: string) =>
    tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Part of the epic.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        parentId: epicId,
      },
      "andy",
    );
  const merge = (id: string) =>
    tracker.updateTicket(
      projectId,
      id,
      { stage: { to: "done", forced: true, reason: "PR merged" } },
      "system",
    );
  const integrations = async () =>
    (await runs.listActive(projectId)).filter((r) => r.step === "integrate");
  const comments = async (id: string) =>
    (await raw.listEvents(projectId, id)).filter((e) => e.kind === "comment").map((e) => e.body);

  /** An epic with two tickets, both In progress. */
  const epicWithTwo = async () => {
    const epic = await tracker.createTicket(
      projectId,
      { type: "epic", title: "Board", body: "The board epic." },
      "andy",
    );
    const a = await child(epic.id, "A");
    const b = await child(epic.id, "B");
    for (const t of [a, b]) {
      await tracker.updateTicket(
        projectId,
        t.id,
        { stage: { to: "in_progress", forced: true, reason: null } },
        "system",
      );
    }
    return { epic, a, b };
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    raw = new InMemoryWorkTracker(() => NOW);
    runs = new InMemoryRunStore(() => NOW);
    const hooks = {
      sleep: noWait,
      onTicketsMerged: async (epic: { projectId: string; id: string }) => {
        await service.integrateEpic(epic.projectId, epic.id);
      },
    };
    tracker = syncEpicStages(raw, undefined, hooks);
    service = new RunService(
      tracker,
      runs,
      new WorkflowExecutor(new InMemoryCodeHost([REPO])),
      () => NOW,
    );
    projectId = (await raw.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await raw.updateProject(projectId, {
      buildEnabled: true,
      runsAtOnce: 2,
      e2eCommand: "pnpm run test:e2e",
    });
  });

  it("GivenAnEpic_WhenItsLastTicketMerges_ThenOneIntegratorTaskStartsOnTheEpic", async () => {
    const { epic, a, b } = await epicWithTwo();

    await merge(a.id);
    expect(await integrations()).toHaveLength(0);
    await merge(b.id);

    const started = await integrations();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ ticketId: epic.id, step: "integrate" });
    expect(started[0]!.prompt).toContain("pnpm run test:e2e");
    expect(started[0]!.prompt).toContain(a.key);

    // A later write on a merged ticket starts no second one.
    await tracker.updateTicket(projectId, b.id, { fields: { archived: true } }, "system");
    expect(await integrations()).toHaveLength(1);
  });

  it("GivenNoE2eCommand_WhenTheLastTicketMerges_ThenNothingStarts", async () => {
    await raw.updateProject(projectId, { e2eCommand: "" });
    const { epic, a, b } = await epicWithTwo();

    await merge(a.id);
    await merge(b.id);

    expect(await integrations()).toHaveLength(0);
    expect((await raw.getTicket(projectId, epic.id))?.queuedStep).toBeNull();
  });

  it("GivenACapBlocksTheStart_WhenTheLastTicketMerges_ThenTheEpicShowsCapAndTheNextPassStartsIt", async () => {
    const { epic, a, b } = await epicWithTwo();
    await merge(a.id);
    // The dial is full: one slot, taken by a build of another ticket.
    await raw.updateProject(projectId, { runsAtOnce: 1 });
    const busy = await raw.createTicket(
      projectId,
      {
        type: "feature",
        title: "Busy",
        body: "Takes the slot.",
        acceptanceCriteria: ["WHEN x THE SYSTEM SHALL y"],
        size: "S",
        sizeReason: "small",
      },
      "andy",
    );
    await raw.updateTicket(
      projectId,
      busy.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    await service.start(projectId, busy.id, "build");

    await merge(b.id);

    expect(await integrations()).toHaveLength(0);
    const waiting = (await raw.getTicket(projectId, epic.id))!;
    expect(waiting.queuedStep).toBe("integrate");
    expect(await comments(epic.id)).toContainEqual(
      expect.stringContaining("The integrator waits: cap"),
    );
    expect(
      ticketStatusLine(waiting, { openQuestions: 0, runs: [], events: [], tickets: [] }, NOW).text,
    ).toContain("Integrator waits: cap");

    // Still capped on this pass: it keeps waiting.
    expect(await service.startQueued(projectId)).toBeNull();
    expect((await raw.getTicket(projectId, epic.id))?.queuedStep).toBe("integrate");

    await service.cancelForTicket(projectId, busy.id);
    const run = await service.startQueued(projectId);

    expect(run).toMatchObject({ ticketId: epic.id, step: "integrate" });
    expect((await raw.getTicket(projectId, epic.id))?.queuedStep).toBeNull();
    expect(await integrations()).toHaveLength(1);
  });
});

describe("integrateResult (AI-857)", () => {
  const output = (over: object = {}) => ({
    summary: "12 e2e tests passed.",
    verdict: "pass",
    command: "pnpm run test:e2e",
    passed: true,
    output: "12 passed",
    blockers: [],
    ...over,
  });

  it("GivenAPassOrAFail_WhenChecked_ThenTheSummaryNamesTheVerdict", () => {
    expect(integrateResult({ step: "integrate" }, output())).toEqual({
      summary: "Integrator: e2e passed (`pnpm run test:e2e`).\n\n12 e2e tests passed.",
    });
    expect(
      integrateResult({ step: "integrate" }, output({ verdict: "fail", passed: false })),
    ).toMatchObject({ summary: expect.stringContaining("Integrator: e2e failed") });
  });

  it("GivenABadResult_WhenChecked_ThenItIsRejected", () => {
    expect(integrateResult({ step: "integrate" }, { summary: "x" })).toMatchObject({
      error: expect.stringContaining("rejected"),
    });
  });
});
