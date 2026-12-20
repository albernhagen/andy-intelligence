import { describe, expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { renderApp } from "@/test/harness";
import { excerpt } from "@/components/TicketPreview";

/** AI-956: every ticket-key link shows a preview card on hover or focus. */
describe("ticket preview card", () => {
  it("GivenATicketLink_WhenFocused_ThenTheCardShowsTheFullTitleStageTypeAndSize", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    const title = "Show a ticket preview card when hovering any ticket link anywhere in the app";
    const t = await harness.service.create(
      "ai",
      { type: "feature", title, body: "**Big picture:** titles get cut off in tight lists." },
      "andy",
    );
    await harness.service.update("ai", t.id, { size: "S" }, "andy");
    await harness.service.create(
      "ai",
      { type: "feature", title: "Other", body: "See AI-1." },
      "andy",
    );
    await harness.router.navigate({ to: "/p/ai/t/AI-2" });
    await screen.findByRole("heading", { name: "AI-2: Other" });
    const link = (await screen.findAllByRole("link", { name: "AI-1" }))[0]!;

    act(() => link.focus());

    const card = await screen.findByRole("tooltip");
    await waitFor(() => expect(card.textContent).toContain(title));
    expect(card.textContent).toContain("Backlog");
    expect(card.textContent).toContain("Feature");
    expect(card.textContent).toContain("Size S");
    expect(card.textContent).toContain("Big picture: titles get cut off");
  });

  it("GivenMarkdownAndALongBody_WhenExcerpted_ThenMarksAreDroppedAndItEndsWithAnEllipsis", () => {
    expect(excerpt("## Why\n\n**Bold** and [a link](https://x.test) `code`")).toBe(
      "Why Bold and a link code",
    );
    const long = excerpt("word ".repeat(100), 20);
    expect(long.length).toBeLessThanOrEqual(20);
    expect(long.endsWith("…")).toBe(true);
  });
});
