import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";

/** AI-553: the browser tab names the page and scope, led by the Needs-you count in that scope. */
describe("tab title", () => {
  it("GivenQuestionsWaiting_WhenAndyMovesAndAnswers_ThenTheTabTitleFollowsWithoutAReload", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const ticket = await h.service.create("ai", readyStory, "andy");
    await h.tracker.askQuestions(
      "ai",
      ticket.id,
      [{ text: "Which layout?", options: ["Columns", "List"] }],
      "agent:run1",
      "run1",
    );
    await h.tracker.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "questions",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    await h.queryClient.invalidateQueries();
    await h.router.navigate({ href: "/p/ai/inbox" });
    await waitFor(() => expect(document.title).toBe("[1] Inbox · ai"));

    await h.router.navigate({ href: "/p/ai/t/AI-1" });
    await waitFor(() => expect(document.title).toBe("[1] AI-1 · ai"));

    await h.router.navigate({ href: "/p/ai/inbox" });
    const item = await screen.findByRole("listitem", { name: "Question: Which layout?" });
    await h.user.click(within(item).getByRole("button", { name: "List" }));
    await waitFor(() => expect(document.title).toBe("Inbox · ai"));
  });
});
