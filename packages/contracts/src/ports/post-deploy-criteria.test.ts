import { describe, expect, it } from "vitest";
import { InMemoryWorkTracker } from "../fakes";
import { postDeployCriteriaOf } from "../entities";
import { TicketFields } from "./work-tracker";

/** ADR-0270: an edit of another field never resets the ticked criteria (Zod 4 `.partial()` defaults). */
describe("postDeployCriteria through ticket edits", () => {
  it("GivenAnEditOfOnlyTheTitle_WhenParsed_ThenNoPostDeployCriteriaKeyIsAdded", () => {
    expect(TicketFields.parse({ title: "New" })).not.toHaveProperty("postDeployCriteria");
  });

  it("GivenTickedCriteria_WhenOnlyTheTitleIsEdited_ThenTheTicksStay", async () => {
    const tracker = new InMemoryWorkTracker(() => new Date("2026-12-10T12:00:00.000Z"));
    const project = await tracker.createProject({ name: "Trail log", key: "TL", repos: [] });
    const t = await tracker.createTicket(
      project.id,
      { title: "Map", acceptanceCriteria: ["WHEN Andy opens / THE SYSTEM SHALL show the map"] },
      "andy",
    );
    await tracker.updateTicket(
      project.id,
      t.id,
      { fields: { postDeployCriteria: t.acceptanceCriteria } },
      "andy",
    );

    await tracker.updateTicket(
      project.id,
      t.id,
      { fields: TicketFields.parse({ title: "Map v2" }) },
      "andy",
    );

    const after = (await tracker.getTicket(project.id, t.id))!;
    expect(after.title).toBe("Map v2");
    expect(postDeployCriteriaOf(after)).toEqual(t.acceptanceCriteria);
  });
});
