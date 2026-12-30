import { describe, expect, it } from "vitest";
import { InMemoryWorkTracker, NEEDS_YOU_NOTE_MAX } from "@andy/contracts";
import { flagForAndy, systemReasonOf } from "./flags";
import { AT } from "./testlib";

describe("systemReasonOf", () => {
  it("GivenALongNoteWithANeedsYouPrefix_WhenStored_ThenThePrefixGoesAndItIsCut", () => {
    const r = systemReasonOf("sync_cap", `Needs you: ${"x".repeat(900)}`, new Date(AT));
    expect(r.note.startsWith("x")).toBe(true);
    expect(r.note).toHaveLength(NEEDS_YOU_NOTE_MAX);
    expect(r.note.endsWith("…")).toBe(true);
  });

  it("GivenAnEmptyNote_WhenStored_ThenTheHeadlineStandsIn", () => {
    expect(systemReasonOf("todo", "  ", new Date(AT)).note).toBe("A step for you");
  });
});

describe("flagForAndy", () => {
  it("GivenATicket_WhenFlagged_ThenTheNoteIsOnTheTimelineAndStoredBesideTheFlag", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "AI", key: "AI" });
    const t = await tracker.createTicket(project.id, { title: "x" }, "andy");
    await flagForAndy(tracker, t, "epic_sync", "Couldn't sync the epic.", new Date(AT));
    const flagged = await tracker.getTicket(project.id, t.id);
    expect(flagged).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "epic_sync", note: "Couldn't sync the epic." },
    });
    const events = await tracker.listEvents(project.id, t.id);
    expect(events.some((e) => e.kind === "comment" && e.body === "Couldn't sync the epic.")).toBe(
      true,
    );
  });
});
