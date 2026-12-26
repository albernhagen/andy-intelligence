import {
  InMemoryWorkTracker,
  NEEDS_YOU_NOTE_MAX,
  type DefaultWorker,
  type Ticket,
} from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { systemReasonOf } from "./needs-you-reason";
import { PROTECTED_ONLY_NOTE, isSessionRouteFlag, keptPathsNote } from "./protected-route";
import { TicketService } from "./tickets";
import { isDispatchable, resolveWorker, workerView } from "./worker";

const ticket = (assignee?: Ticket["overrides"]["assignee"]) => ({
  overrides: assignee ? { assignee } : {},
});
const project = (defaultWorker: DefaultWorker) => ({ defaultWorker });

describe("resolveWorker", () => {
  it.each(["agent", "me", "ask"] as const)(
    "GivenNoOverride_WhenDefaultIs%s_ThenTheDefaultApplies",
    (value) => {
      expect(resolveWorker(ticket(), project(value))).toBe(value);
    },
  );

  it("GivenAMeOverride_WhenTheDefaultIsAgent_ThenTheWorkerIsMe", () => {
    expect(resolveWorker(ticket("me"), project("agent"))).toBe("me");
  });

  it("GivenAnAgentOverride_WhenTheDefaultIsMe_ThenTheWorkerIsAgent", () => {
    expect(resolveWorker(ticket("agent"), project("me"))).toBe("agent");
  });

  it("GivenAHarnessKeyOverride_WhenTheDefaultIsAsk_ThenTheWorkerIsAgent", () => {
    expect(resolveWorker(ticket("claude-code"), project("ask"))).toBe("agent");
  });

  it("GivenASessionOverride_WhenTheDefaultIsAgent_ThenTheWorkerIsSession", () => {
    expect(resolveWorker(ticket("session"), project("agent"))).toBe("session");
  });
});

describe("isDispatchable", () => {
  it("GivenAnAgentWorker_WhenChecked_ThenItIsDispatchable", () => {
    expect(isDispatchable(ticket(), project("agent"))).toBe(true);
    expect(isDispatchable(ticket("agent"), project("ask"))).toBe(true);
  });

  it("GivenAndyOrNoWorker_WhenChecked_ThenItIsNotDispatchable", () => {
    expect(isDispatchable(ticket(), project("me"))).toBe(false);
    expect(isDispatchable(ticket(), project("ask"))).toBe(false);
    expect(isDispatchable(ticket("me"), project("agent"))).toBe(false);
  });

  it("GivenASessionHold_WhenChecked_ThenItIsNotDispatchable", () => {
    expect(isDispatchable(ticket("session"), project("agent"))).toBe(false);
  });
});

describe("workerView", () => {
  it("GivenAHarnessKeyOverride_WhenViewed_ThenItReadsAsAnAgentPick", () => {
    expect(workerView(ticket("claude-code"), project("me"))).toEqual({
      worker: "agent",
      override: "agent",
      projectDefault: "me",
    });
  });

  it("GivenNoOverride_WhenViewed_ThenOverrideIsNull", () => {
    expect(workerView(ticket(), project("ask"))).toEqual({
      worker: "ask",
      override: null,
      projectDefault: "ask",
    });
  });
});

describe("TicketService.setWorker", () => {
  async function setup(dispatchNext = vi.fn(async () => null)) {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "AI", key: "AI" });
    const service = new TicketService(tracker, null, dispatchNext);
    const created = await tracker.createTicket(
      "ai",
      { title: "T", overrides: { tier: "strong" } },
      "andy",
    );
    return { tracker, service, created, dispatchNext };
  }

  it("GivenAPinnedTier_WhenTheWorkerIsSetAndCleared_ThenTheTierStays", async () => {
    const { tracker, service, created } = await setup();

    await service.setWorker("ai", created.id, "me", "andy");
    expect((await tracker.getTicket("ai", created.id))?.overrides).toEqual({
      tier: "strong",
      assignee: "me",
    });

    await service.setWorker("ai", created.id, null, "andy");
    expect((await tracker.getTicket("ai", created.id))?.overrides).toEqual({ tier: "strong" });
  });

  it("GivenAHarnessPin_WhenAgentIsPicked_ThenThePinStays", async () => {
    const { tracker, service, created } = await setup();
    await tracker.updateTicket(
      "ai",
      created.id,
      { fields: { overrides: { assignee: "claude-code" } } },
      "andy",
    );

    const view = await service.setWorker("ai", created.id, "agent", "andy");

    expect(view).toMatchObject({ worker: "agent", override: "agent" });
    expect((await tracker.getTicket("ai", created.id))?.overrides.assignee).toBe("claude-code");
  });

  describe("a session-routed ticket (AI-1192)", () => {
    async function routed(touches: string[] = [".github/workflows/ci.yml", "apps/web/a.ts"]) {
      const s = await setup();
      await s.tracker.updateTicket(
        "ai",
        s.created.id,
        {
          fields: {
            touches,
            size: "S",
            overrides: { assignee: "me" },
            needsAttention: true,
            needsYouReason: systemReasonOf("todo", keptPathsNote(touches), new Date()),
          },
        },
        "system",
      );
      return s;
    }

    it("GivenTheSessionFlag_WhenAndyPicksAgent_ThenTheFlagClearsAndItDispatches", async () => {
      const { tracker, service, created, dispatchNext } = await routed();
      const view = await service.setWorker("ai", created.id, "agent", "andy");
      const t = await tracker.getTicket("ai", created.id);
      expect(t?.needsAttention).toBe(false);
      expect(t?.needsYouReason ?? null).toBeNull();
      expect(view.blocked ?? null).toBeNull();
      expect(dispatchNext).toHaveBeenCalledWith("ai");
    });

    it("GivenTheSessionFlag_WhenTheSystemPicksAgent_ThenItIsRefusedAndTheFlagStays", async () => {
      const { tracker, service, created } = await routed();
      await expect(service.setWorker("ai", created.id, "agent", "system")).rejects.toThrow();
      expect((await tracker.getTicket("ai", created.id))?.needsAttention).toBe(true);
    });

    it("GivenAnotherFlag_WhenAndyPicksAgent_ThenTheFlagStays", async () => {
      const { tracker, service, created } = await routed();
      await tracker.updateTicket(
        "ai",
        created.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: systemReasonOf("questions", "Questions wait.", new Date()),
          },
        },
        "system",
      );
      await service.setWorker("ai", created.id, "agent", "andy");
      expect((await tracker.getTicket("ai", created.id))?.needsAttention).toBe(true);
    });

    it("GivenTheProtectedOnlyFlag_WhenAndyPicksAgent_ThenTheFlagClears", async () => {
      const { tracker, service, created } = await routed();
      await tracker.updateTicket(
        "ai",
        created.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: systemReasonOf("todo", PROTECTED_ONLY_NOTE, new Date()),
          },
        },
        "system",
      );
      await service.setWorker("ai", created.id, "agent", "andy");
      expect((await tracker.getTicket("ai", created.id))?.needsAttention).toBe(false);
    });

    it("isSessionRouteFlag matches a cut kept note, not other notes or reasons", () => {
      const flag = (reason: Ticket["needsYouReason"]) =>
        isSessionRouteFlag({ needsAttention: true, needsYouReason: reason });
      const note = keptPathsNote(["a/b", "c/d"]) + " x".repeat(NEEDS_YOU_NOTE_MAX);
      expect(flag(systemReasonOf("todo", note, new Date()))).toBe(true);
      expect(flag(systemReasonOf("todo", "Something else.", new Date()))).toBe(false);
      expect(flag(systemReasonOf("questions", note, new Date()))).toBe(false);
      expect(isSessionRouteFlag({ needsAttention: false, needsYouReason: null })).toBe(false);
    });

    it("GivenAnArchivedTicket_WhenAndyPicksAgent_ThenTheAnswerSaysWhyItWaits", async () => {
      const { tracker, service, created } = await routed();
      await tracker.updateTicket("ai", created.id, { fields: { archived: true } }, "system");
      const view = await service.setWorker("ai", created.id, "agent", "andy");
      expect(view.blocked).toBe("Archived");
      const events = await tracker.listEvents("ai", created.id);
      expect(events.some((e) => e.body?.startsWith("Build still waits"))).toBe(true);
    });
  });

  it("GivenASwitch_WhenTheResultIsAnAgent_ThenOnlyThatDispatches", async () => {
    const { service, created, dispatchNext } = await setup();

    await service.setWorker("ai", created.id, "me", "andy");
    expect(dispatchNext).not.toHaveBeenCalled();

    await service.setWorker("ai", created.id, "agent", "andy");
    expect(dispatchNext).toHaveBeenCalledWith("ai");
  });

  describe("a session's hold (AI-1267)", () => {
    async function ready() {
      const s = await setup();
      await s.tracker.updateTicket(
        "ai",
        s.created.id,
        { stage: { to: "ready", forced: true, reason: null } },
        "andy",
      );
      return s;
    }

    it("GivenAReadyTicket_WhenASessionHoldsIt_ThenNothingDispatchesAndTheViewSaysSession", async () => {
      const { service, created, dispatchNext } = await ready();

      const view = await service.setWorker("ai", created.id, "session", "andy");

      expect(view).toMatchObject({ worker: "session", override: "session" });
      expect(dispatchNext).not.toHaveBeenCalled();
    });

    it("GivenAnEpic_WhenASessionTriesToHoldIt_ThenItIsRefused", async () => {
      const { tracker, service } = await setup();
      const epic = await tracker.createTicket("ai", { title: "E", type: "epic" }, "andy");

      await expect(service.setWorker("ai", epic.id, "session", "andy")).rejects.toThrow(
        /is an epic/,
      );
    });

    it("GivenASessionHold_WhenAndyHandsItBack_ThenTheAgentDispatches", async () => {
      const { tracker, service, created, dispatchNext } = await ready();
      await service.setWorker("ai", created.id, "session", "andy");

      await service.setWorker("ai", created.id, "agent", "andy");

      expect((await tracker.getTicket("ai", created.id))?.overrides.assignee).toBe("agent");
      expect(dispatchNext).toHaveBeenCalledWith("ai");
    });

    it("GivenASessionHold_WhenItsPrMerges_ThenThePickClears", async () => {
      const { tracker, service, created } = await setup();
      await service.setWorker("ai", created.id, "session", "andy");
      await tracker.updateTicket(
        "ai",
        created.id,
        { stage: { to: "ready_for_review", forced: true, reason: null } },
        "andy",
      );

      await service.followPullRequest("ai", created.id, "verifying", "PR merged");

      const after = await tracker.getTicket("ai", created.id);
      expect(after?.stage).toBe("verifying");
      expect(after?.overrides).toEqual({ tier: "strong" });
    });

    it("GivenASessionHoldAlreadyInVerifying_WhenAnotherPrMergesAndNothingMoves_ThenThePickStays", async () => {
      const { tracker, service, created } = await setup();
      await service.setWorker("ai", created.id, "session", "andy");
      await tracker.updateTicket(
        "ai",
        created.id,
        { stage: { to: "verifying", forced: true, reason: null } },
        "andy",
      );

      expect(await service.followPullRequest("ai", created.id, "verifying", "PR merged")).toEqual(
        [],
      );

      expect((await tracker.getTicket("ai", created.id))?.overrides.assignee).toBe("session");
    });

    it("GivenASessionHold_WhenItsPrOpens_ThenThePickStays", async () => {
      const { tracker, service, created } = await setup();
      await service.setWorker("ai", created.id, "session", "andy");
      await tracker.updateTicket(
        "ai",
        created.id,
        { stage: { to: "in_progress", forced: true, reason: null } },
        "andy",
      );

      await service.followPullRequest("ai", created.id, "ready_for_review", "PR opened");

      expect((await tracker.getTicket("ai", created.id))?.overrides.assignee).toBe("session");
    });

    it("GivenASessionHold_WhenTheTicketMovesToDone_ThenThePickClears", async () => {
      const { tracker, service, created } = await setup();
      await service.setWorker("ai", created.id, "session", "andy");

      await service.move("ai", created.id, "done", "andy", { force: true });

      expect((await tracker.getTicket("ai", created.id))?.overrides).toEqual({ tier: "strong" });
    });
  });
});
