import {
  InMemoryAutopilotLog,
  InMemoryWorkTracker,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS } from "./autopilot";
import {
  AutopilotEpicSync,
  RECOMPUTE_REASON,
  epicSyncChoice,
  type EpicSyncContext,
} from "./autopilot-epic-sync";
import { EPIC_SYNC_RETRIES, syncEpicStages } from "./epic-state";
import { TicketService } from "./tickets";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const reason = { kind: "system", cause: "epic_sync", note: "x", at: NOW.toISOString() } as const;
const flagged = (over: Partial<Ticket> = {}) =>
  ({
    id: "e1",
    stage: "backlog",
    archived: false,
    needsAttention: true,
    needsYouReason: reason,
    ...over,
  }) as Ticket;
const ctx: EpicSyncContext = {
  enabled: true,
  undone: new Set(),
  lastDay: 0,
  recomputedToday: new Set(),
};

describe("epicSyncChoice (AI-865)", () => {
  it("GivenAnEpicSyncFlag_WhenChosen_ThenItRecomputes", () => {
    expect(epicSyncChoice(flagged(), ctx)).toEqual({
      act: true,
      kind: "recompute_epic_stage",
      reason: RECOMPUTE_REASON,
    });
  });

  it.each([
    ["another cause", flagged({ needsYouReason: { ...reason, cause: "todo" } })],
    ["no flag", flagged({ needsAttention: false })],
    ["a cancelled epic", flagged({ stage: "cancelled" })],
  ] as const)("GivenNotOne_%s_WhenChosen_ThenNull", (_, ticket) => {
    expect(epicSyncChoice(ticket, ctx)).toBeNull();
  });

  it.each([
    ["off", { ...ctx, enabled: false }],
    ["undone", { ...ctx, undone: new Set(["e1"]) }],
    ["recomputed_once", { ...ctx, recomputedToday: new Set(["e1"]) }],
    ["daily_cap", { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
  ] as const)("GivenAutopilotMustLeaveIt_WhenChosen_ThenItAsksWith%s", (why, c) => {
    expect(epicSyncChoice(flagged(), c)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/\.$/);
  });
});

describe("AutopilotEpicSync (AI-865)", () => {
  let raw: InMemoryWorkTracker;
  let tracker: WorkTracker;
  let store: InMemoryAutopilotLog;
  let autopilot: AutopilotEpicSync;
  let epic: Ticket;
  let child: Ticket;
  let n: number;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    raw = new InMemoryWorkTracker(() => NOW);
    await raw.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    await raw.updateProject("ai", { autopilot: true });
    store = new InMemoryAutopilotLog();
    n = 0;
    tracker = syncEpicStages(raw, undefined, {
      sleep: async () => {},
      onFlagged: async (projectId, epicId) => {
        await autopilot.onFlagged(projectId, epicId);
      },
    });
    const service = new TicketService(tracker);
    autopilot = new AutopilotEpicSync(
      raw,
      store,
      service,
      () => NOW,
      () => `a${++n}`,
    );
    epic = await raw.createTicket("ai", { type: "epic", title: "Epic" }, "andy");
    child = await raw.createTicket("ai", { title: "Child", parentId: epic.id }, "andy");
  });

  /** The child moves while the store fails every count for `failures` calls. */
  const moveWhileFailing = async (failures: number) => {
    const counts = vi.spyOn(raw, "countChildrenByStage");
    for (let i = 0; i < failures; i++) counts.mockRejectedValueOnce(new Error("store down"));
    await tracker.updateTicket(
      "ai",
      child.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
  };
  const current = async () => (await raw.getTicket("ai", epic.id))!;

  it("GivenTheSyncFailsAfterItsRetries_WhenFlagged_ThenAutopilotPressesOnceAndLogsIt", async () => {
    await moveWhileFailing(EPIC_SYNC_RETRIES + 1);
    const now = await current();
    expect(now.stage).toBe("in_progress");
    expect(now.needsAttention).toBe(false);
    const actions = (await store.get("ai"))!.actions;
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: "recompute_epic_stage",
      subject: { type: "ticket", id: epic.id },
      reason: RECOMPUTE_REASON,
      undoneAt: null,
    });
    const comments = (await raw.listEvents("ai", epic.id)).filter((e) => e.kind === "comment");
    expect(comments.at(-1)?.body).toContain("Undo it in Settings → Automation.");
  });

  it("GivenAutopilotPressedToday_WhenFlaggedAgain_ThenTheFlagWaitsForAndy", async () => {
    await moveWhileFailing(EPIC_SYNC_RETRIES + 1);
    await raw.updateTicket(
      "ai",
      child.id,
      { stage: { to: "backlog", forced: true, reason: null } },
      "andy",
    );
    await moveWhileFailing(99);
    expect((await current()).needsYouReason).toMatchObject({ cause: "epic_sync" });
    expect((await store.get("ai"))!.actions).toHaveLength(1);
  });

  it("GivenThePressStillFails_WhenFlagged_ThenItIsLoggedOnceAndTheFlagStays", async () => {
    await moveWhileFailing(99);
    expect((await current()).needsYouReason).toMatchObject({ cause: "epic_sync" });
    const actions = (await store.get("ai"))!.actions;
    expect(actions).toHaveLength(1);
    expect(actions[0]!.reason).toContain("it still failed");
  });

  it("GivenAutopilotIsOff_WhenFlagged_ThenNothingIsPressed", async () => {
    await raw.updateProject("ai", { autopilot: false });
    await moveWhileFailing(EPIC_SYNC_RETRIES + 1);
    expect((await current()).needsYouReason).toMatchObject({ cause: "epic_sync" });
    expect(await store.get("ai")).toBeNull();
  });

  it("GivenAPress_WhenUndone_ThenTheFlagIsBack", async () => {
    await moveWhileFailing(EPIC_SYNC_RETRIES + 1);
    const action = (await store.get("ai"))!.actions[0]!;
    await autopilot.putBack("ai", action, "andy");
    const now = await current();
    expect(now.needsAttention).toBe(true);
    expect(now.needsYouReason).toMatchObject({ kind: "system", cause: "epic_sync" });
  });

  it("GivenAFlagNotPressedWhenRaised_WhenAPassRuns_ThenItIsPressed", async () => {
    await raw.updateProject("ai", { autopilot: false });
    await moveWhileFailing(EPIC_SYNC_RETRIES + 1);
    await raw.updateProject("ai", { autopilot: true });
    const taken = await autopilot.pass("ai", 5);
    expect(taken.map((a) => a.kind)).toEqual(["recompute_epic_stage"]);
    expect((await current()).needsAttention).toBe(false);
    expect(await autopilot.pass("ai", 5)).toEqual([]);
  });
});
