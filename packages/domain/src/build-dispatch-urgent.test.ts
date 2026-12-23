import {
  InMemoryCodeHost,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BuildDispatcher } from "./build-dispatch";
import { startNextAgentTask } from "./dispatch-order";
import { RefineDispatcher } from "./refine-dispatch";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";
import { TicketService } from "./tickets";

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};

/** AI-1151: an urgent Ready ticket takes the free slot first; its blockers still hold it. */
describe("BuildDispatcher urgent tickets (AI-1151)", () => {
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let runs: RunService;
  let dispatcher: BuildDispatcher;
  let projectId: string;
  let ms: number;
  const now = () => new Date((ms += 1000));

  const ticket = (title: string, extra: Partial<NewTicket> = {}) =>
    tracker.createTicket(
      projectId,
      {
        type: "feature",
        title,
        body: "Andy can't see his tickets.",
        acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list his tickets"],
        size: "S",
        sizeReason: "one screen",
        touches: [`areas/${title}/**`],
        ...extra,
      },
      "andy",
    );
  const inReady = async (title: string, extra: Partial<NewTicket> = {}) =>
    tracker.updateTicket(
      projectId,
      (await ticket(title, extra)).id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  const markUrgent = (id: string) =>
    tracker.updateTicket(projectId, id, { fields: { urgent: true } }, "andy");
  const builds = async (ticketId: string) =>
    (await runStore.listForTicket(projectId, ticketId)).filter((r) => r.step === "build");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    ms = Date.parse("2026-12-23T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    runStore = new InMemoryRunStore(now);
    const host = new InMemoryCodeHost([REPO]);
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO.fullName] })).id;
    await tracker.updateProject(projectId, {
      autoRefine: false,
      autoBuild: true,
      buildEnabled: true,
      runsAtOnce: 1,
    });
    runs = new RunService(tracker, runStore, new WorkflowExecutor(host), now);
    dispatcher = new BuildDispatcher(tracker, runStore, runs, now, null);
  });

  it("GivenAnUrgentTicketBelowOthers_WhenASlotFrees_ThenItsBuildStartsFirst", async () => {
    const top = await inReady("Top");
    const urgent = await inReady("Urgent");
    await markUrgent(urgent.id);
    expect((await dispatcher.next(projectId))?.ticketId).toBe(urgent.id);
    expect(await builds(top.id)).toEqual([]);
  });

  it("GivenAnUrgentTicketWithAnOpenBlocker_WhenNext_ThenItWaitsAndTheNextTicketStarts", async () => {
    const blocker = await ticket("Blocker");
    const other = await inReady("Other");
    const urgent = await inReady("Urgent", { blockedBy: [blocker.key] });
    await markUrgent(urgent.id);
    expect((await dispatcher.next(projectId))?.ticketId).toBe(other.id);
    expect(await builds(urgent.id)).toEqual([]);
  });

  describe("with the refine dispatcher, as one dispatch event runs them", () => {
    const urgentInUpNextAndReadyBuild = async (runsAtOnce: number) => {
      const tickets = new TicketService(tracker, runs, async () => null);
      const ready = await inReady("Ready");
      const urgent = await tickets.create(projectId, { type: "feature", title: "Urgent" }, "andy", {
        upNext: true,
      });
      await markUrgent(urgent.id);
      await tracker.updateProject(projectId, { autoRefine: true, runsAtOnce });
      const refiner = new RefineDispatcher(tracker, runStore, runs, now);
      const started = await startNextAgentTask(projectId, { refiner, builder: dispatcher });
      const refines = (await runStore.listForTicket(projectId, urgent.id)).filter(
        (r) => r.step === "refine",
      );
      return { ready, urgent, started, refines };
    };

    it("GivenAnUrgentUpNextTicketAndAReadyTicketWithOneSlot_WhenDispatched_ThenTheRefineStartsAndTheBuildWaits", async () => {
      const { ready, urgent, started, refines } = await urgentInUpNextAndReadyBuild(1);
      expect(started?.ticketId).toBe(urgent.id);
      expect(refines).toHaveLength(1);
      expect(await builds(ready.id)).toEqual([]);
    });

    it("GivenAnUrgentUpNextTicketAndAReadyTicketWithTwoSlots_WhenDispatched_ThenBothStart", async () => {
      const { ready, urgent, started, refines } = await urgentInUpNextAndReadyBuild(2);
      expect(started?.ticketId).toBe(urgent.id);
      expect(refines).toHaveLength(1);
      expect(await builds(ready.id)).toHaveLength(1);
    });
  });

  it("GivenAnAgent_WhenItMarksATicketUrgent_ThenItIsRefusedAndOnlyTheOwnerCan", async () => {
    const tickets = new TicketService(tracker, runs, async () => null);
    const t = await ticket("Board");
    await expect(
      tickets.update(projectId, t.id, { urgent: true }, "agent:run-1"),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      tickets.update(projectId, t.id, { urgent: true }, "autopilot"),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect((await tickets.update(projectId, t.id, { urgent: true }, "andy")).urgent).toBe(true);
  });
});
