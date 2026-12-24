import { describe, expect, it } from "vitest";
import {
  QUESTION_LIST_READ_MAX,
  RUN_LIST_READ_MAX,
  TICKET_EVENT_READ_MAX,
  TICKET_LIST_READ_MAX,
  type NewRun,
} from "../ports";
import { InMemoryWorkTracker } from "./index";
import { InMemoryRunStore } from "./run-store";

// The fakes cut a list read at the same caps as the adapters (AI-1079).
describe("read caps on the in-memory fakes (AI-1079)", () => {
  const run = (ticketId: string): NewRun => ({
    projectId: "ai",
    ticketId,
    step: "refine",
    route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
    tier: null,
    deadline: "2026-11-04T13:00:00.000Z",
    prompt: "Read the ticket.",
    maxTurns: 30,
  });

  it("GivenMoreRunsThanTheCap_WhenListed_ThenEachReadStopsAtTheCap", async () => {
    const store = new InMemoryRunStore();
    for (let i = 0; i <= RUN_LIST_READ_MAX; i++) await store.create(run("t1"));
    expect(await store.listForTicket("ai", "t1")).toHaveLength(RUN_LIST_READ_MAX);
    // One read per active status: queued runs alone fill one status's cap.
    expect(await store.listActive("ai")).toHaveLength(RUN_LIST_READ_MAX);
  });

  it("GivenMoreEventsThanTheCap_WhenListed_ThenTheOldestCapAreReturned", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ key: "AI", name: "AI" });
    const ticket = await tracker.createTicket(project.id, { title: "t" }, "system");
    for (let i = 0; i < TICKET_EVENT_READ_MAX; i++) {
      await tracker.addComment(project.id, ticket.id, `c${i}`, "system");
    }
    const events = await tracker.listEvents(project.id, ticket.id);
    expect(events).toHaveLength(TICKET_EVENT_READ_MAX);
    expect(events[0]?.kind).toBe("created");
  });

  it("GivenMoreTicketsAndQuestionsThanTheCaps_WhenListed_ThenEachListStopsAtItsCap", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ key: "AI", name: "AI" });
    const ticket = await tracker.createTicket(project.id, { title: "t" }, "system");
    for (let i = 1; i < TICKET_LIST_READ_MAX + 1; i++) {
      await tracker.createTicket(project.id, { title: `t${i}` }, "system");
    }
    for (let i = 0; i <= QUESTION_LIST_READ_MAX; i++) {
      await tracker.askQuestion(project.id, ticket.id, { text: `q${i}?` }, "system");
    }
    expect(await tracker.listTickets(project.id)).toHaveLength(TICKET_LIST_READ_MAX);
    expect(await tracker.listTicketsChangedSince(project.id, "")).toHaveLength(
      TICKET_LIST_READ_MAX,
    );
    expect(await tracker.listQuestions({ projectId: project.id })).toHaveLength(
      QUESTION_LIST_READ_MAX,
    );
  });
});
