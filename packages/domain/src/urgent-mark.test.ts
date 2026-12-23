import { InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { TicketService } from "./tickets";

/** AI-1150 (ADR-0519): Andy's urgent mark through the one edit path REST and MCP share. */
describe("TicketService urgent mark", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  it("GivenANewTicket_WhenCreatedWithoutTheMark_ThenItIsNotUrgent", async () => {
    const t = await service.create(projectId, { title: "Plain" }, "user:andy");
    expect(t.urgent).toBe(false);
  });

  it("GivenANewTicket_WhenCreatedUrgent_ThenItIsStoredUrgent", async () => {
    const t = await service.create(projectId, { title: "Hot", urgent: true }, "user:andy");
    expect((await tracker.getTicket(projectId, t.id))?.urgent).toBe(true);
  });

  it("GivenATicketInUpNext_WhenMarkedAndCleared_ThenEachChangeIsInItsHistoryWithItsActorAndRanksStay", async () => {
    const created = await service.create(projectId, { title: "Hot" }, "user:andy");
    const t = await service.setUpNext(projectId, created.id, { upNext: true }, "user:andy");

    const marked = await service.update(projectId, t.id, { urgent: true }, "user:andy");
    expect(marked.urgent).toBe(true);
    expect(marked.rank).toBe(t.rank);
    expect(marked.upNextRank).toBe(t.upNextRank);

    const cleared = await service.update(projectId, t.id, { urgent: false }, "user:other");
    expect(cleared.urgent).toBe(false);

    const changes = (await tracker.listEvents(projectId, t.id))
      .filter((e) => e.kind === "fields_changed")
      .filter((e) => "urgent" in (e.data.diff as Record<string, unknown>));
    expect(changes.map((e) => [e.actor, e.data.diff])).toEqual([
      ["user:andy", { urgent: { from: false, to: true } }],
      ["user:other", { urgent: { from: true, to: false } }],
    ]);
  });
});
