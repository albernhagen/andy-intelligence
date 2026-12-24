import { InMemoryWorkTracker, Ticket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TicketService, type DomainError } from "./tickets";

/** AI-1198 (ADR-0559): a ticket's stored link to the ticket it came from. */
describe("TicketService a ticket's source (AI-1198)", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    service = new TicketService(tracker);
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  const rejects = (p: Promise<unknown>, code: DomainError["code"]) =>
    expect(p).rejects.toMatchObject({ name: "DomainError", code });

  it("GivenASourceKey_WhenABugIsCreated_ThenTheSourcesIdIsStored", async () => {
    const source = await service.create(projectId, { title: "S" }, "andy");
    const bug = await service.create(
      projectId,
      { type: "bug", title: "B", sourceTicketId: source.key },
      "andy",
    );
    expect(bug.sourceTicketId).toBe(source.id);
  });

  it("GivenASourceId_WhenATicketIsEdited_ThenThatIdIsStoredAndNullClearsIt", async () => {
    const source = await service.create(projectId, { title: "S" }, "andy");
    const bug = await service.create(projectId, { type: "bug", title: "B" }, "andy");
    const linked = await service.update(projectId, bug.id, { sourceTicketId: source.id }, "andy");
    expect(linked.sourceTicketId).toBe(source.id);
    const cleared = await service.update(projectId, bug.id, { sourceTicketId: null }, "andy");
    expect(cleared.sourceTicketId).toBeNull();
  });

  it("GivenASourceThatDoesNotExist_WhenCreated_ThenRefusedAndNothingCreated", async () => {
    await expect(
      service.create(projectId, { title: "B", sourceTicketId: "AI-99" }, "andy"),
    ).rejects.toMatchObject({
      code: "invalid_reference",
      message: "AI-99 is not in this project",
    });
    expect(await tracker.listTickets(projectId)).toEqual([]);
  });

  it("GivenASourceThatIsNeitherAKeyNorAnId_WhenCreated_ThenRefusedWithoutAStoreRead", async () => {
    const read = vi.spyOn(tracker, "getTicket");
    await rejects(
      service.create(projectId, { title: "B", sourceTicketId: "a/b" }, "andy"),
      "invalid_reference",
    );
    expect(read).not.toHaveBeenCalled();
  });

  it("GivenASourceInAnotherProject_WhenCreatedOrEdited_ThenRefusedAndNothingStored", async () => {
    const ops = (await tracker.createProject({ name: "Ops", key: "OPS" })).id;
    const other = await service.create(ops, { title: "S" }, "andy");
    for (const ref of [other.id, other.key]) {
      await rejects(
        service.create(projectId, { title: "B", sourceTicketId: ref }, "andy"),
        "invalid_reference",
      );
    }
    const bug = await service.create(projectId, { title: "B" }, "andy");
    await rejects(
      service.update(projectId, bug.id, { sourceTicketId: other.id }, "andy"),
      "invalid_reference",
    );
    expect((await tracker.getTicket(projectId, bug.id))?.sourceTicketId).toBeNull();
  });

  it("GivenTheTicketItself_WhenEdited_ThenRefusedAndNothingStored", async () => {
    const bug = await service.create(projectId, { title: "B" }, "andy");
    await expect(
      service.update(projectId, bug.id, { sourceTicketId: bug.key }, "andy"),
    ).rejects.toMatchObject({
      code: "invalid_reference",
      message: "AI-1 can't be its own source",
    });
    expect((await tracker.getTicket(projectId, bug.id))?.sourceTicketId).toBeNull();
  });

  it("GivenAnOlderDocumentWithoutTheField_WhenRead_ThenItsSourceIsNull", async () => {
    const t = await service.create(projectId, { title: "Old" }, "andy");
    const { sourceTicketId: _, ...older } = t;
    expect(Ticket.parse(older).sourceTicketId).toBeNull();
  });
});
