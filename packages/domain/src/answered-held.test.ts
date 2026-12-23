import { InMemoryWorkTracker, type Assumption } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { needsYouAction, needsYouAdvice } from "./needs-you-reason";
import { TicketService } from "./tickets";

/**
 * AI-1199: answering the last open question while a held question remains left the flag as
 * `questions` with nothing to answer (AI-704). It must name the held question, with Accept.
 */

const NOW = new Date("2026-12-23T20:10:00.000Z");

function held(): Assumption {
  return {
    id: "run1-a1",
    text: "Raise to 32,000.",
    question: "Raise the cap to 32,000 tokens?",
    options: ["Raise to 32,000 tokens", "Raise to 24,000 tokens"],
    cost: "spend",
    confidence: "unsure",
    demotedBy: "daily_cap",
    runId: "run1",
    status: "assumed",
    questionId: null,
    answeredAt: null,
    settledBy: null,
    createdAt: NOW.toISOString(),
    context: "Each turn reserves spend for its full cap.",
    choices: [
      { label: "Raise to 32,000 tokens", consequence: "Doubles the reservation." },
      { label: "Raise to 24,000 tokens", consequence: "Half the increase." },
    ],
    recommendation: { answer: "Raise to 32,000 tokens", reason: "A cut-off turn wastes it." },
  };
}

describe("answering with a held question left (AI-1199)", () => {
  let tracker: InMemoryWorkTracker;
  let service: TicketService;
  let projectId: string;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    service = new TicketService(
      tracker,
      null,
      async () => null,
      () => NOW,
    );
    projectId = (await tracker.createProject({ name: "AI", key: "AI" })).id;
  });

  async function ticketWithQuestion(assumptions: Assumption[]) {
    const t = await service.create(
      projectId,
      {
        type: "chore",
        title: "Size chat caps",
        body: "Raise the caps of chat steps that are cut off.",
        acceptanceCriteria: ["When a step is cut off, the system shall raise its cap."],
        size: "S",
        sizeReason: "Constants.",
      },
      "andy",
      { upNext: true },
    );
    await tracker.updateTicket(
      projectId,
      t.id,
      { fields: { refineAssumptions: assumptions } },
      "andy",
    );
    const q = await service.ask(projectId, t.id, { text: "What does the card show?" }, "system");
    return { t, q };
  }

  it("GivenAHeldQuestion_WhenTheLastOpenQuestionIsAnswered_ThenTheFlagNamesTheHeldQuestionWithAccept", async () => {
    const { t, q } = await ticketWithQuestion([held()]);

    await service.answer(q.id, "Two of 40 turns cut off.", "ui", "andy");

    const after = await tracker.getTicket(projectId, t.id);
    expect(after?.needsAttention).toBe(true);
    expect(after?.needsYouReason).toMatchObject({ kind: "system", cause: "not_ready" });
    const advice = after ? needsYouAdvice(after) : null;
    expect(advice?.held.map((h) => h.id)).toEqual(["run1-a1"]);
    expect(advice ? needsYouAction(advice, null) : null).toMatchObject({
      kind: "accept_assumption",
      assumptionId: "run1-a1",
    });
  });

  it("GivenNoHeldQuestion_WhenTheLastOpenQuestionIsAnswered_ThenTheFlagClears", async () => {
    const { t, q } = await ticketWithQuestion([]);

    await service.answer(q.id, "Two of 40 turns cut off.", "ui", "andy");

    expect((await tracker.getTicket(projectId, t.id))?.needsAttention).toBe(false);
  });
});
