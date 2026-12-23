import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";

/**
 * AI-1150: the urgent mark on the board. A card's flag sets or clears it; Up next and Ready list
 * urgent cards first, without changing any stored rank.
 */

const card = (key: string) => document.querySelector<HTMLElement>(`[data-ticket="${key}"]`)!;
const keysIn = (lane: string) =>
  [...screen.getByRole("region", { name: lane }).querySelectorAll("[data-ticket]")].map((c) =>
    c.getAttribute("data-ticket"),
  );

async function project() {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI" });
  return harness;
}

describe("urgent mark on the board", () => {
  it("GivenAnUpNextCard_WhenAndyFlagsItThenClearsIt_ThenTheCardAndStoreFollowAndHistorySaysWho", async () => {
    const harness = await project();
    const t = await harness.service.create("ai", { title: "Fix it" }, "andy", { upNext: true });
    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByText("AI-1");

    await harness.user.click(screen.getByRole("button", { name: "Mark AI-1 urgent" }));

    await waitFor(() => expect(within(card("AI-1")).getByText("Urgent")).toBeTruthy());
    expect((await harness.tracker.getTicket("ai", t.id))?.urgent).toBe(true);
    const clear = await screen.findByRole("button", { name: "Clear the urgent mark on AI-1" });
    expect(clear.getAttribute("aria-pressed")).toBe("true");

    await harness.user.click(clear);

    await waitFor(() => expect(within(card("AI-1")).queryByText("Urgent")).toBeNull());
    expect((await harness.tracker.getTicket("ai", t.id))?.urgent).toBe(false);
    const changes = (await harness.tracker.listEvents("ai", t.id))
      .filter((e) => e.kind === "fields_changed" && "urgent" in (e.data.diff as object))
      .map((e) => ({ actor: e.actor, diff: e.data.diff }));
    expect(changes).toEqual([
      {
        actor: expect.not.stringMatching(/^(system|agent:)/),
        diff: { urgent: { from: false, to: true } },
      },
      {
        actor: expect.not.stringMatching(/^(system|agent:)/),
        diff: { urgent: { from: true, to: false } },
      },
    ]);
  });

  it("GivenAnIdeaCard_WhenTheBoardLoads_ThenItHasNoUrgentFlag", async () => {
    // Ideas keep the corner for their checkbox; the ticket page and New dialog still set it.
    const harness = await project();
    await harness.service.create("ai", { title: "Someday" }, "andy");
    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByText("AI-1");

    expect(screen.queryByRole("button", { name: "Mark AI-1 urgent" })).toBeNull();
  });

  it("GivenAnUrgentTicketBelowOthers_WhenTheBoardLoads_ThenUpNextAndReadyListItFirstAndRanksStay", async () => {
    const harness = await project();
    for (const title of ["A", "B", "C"]) {
      await harness.service.create("ai", { title }, "andy", { upNext: true });
    }
    for (const title of ["D", "E"]) {
      const t = await harness.service.create("ai", { ...readyStory, title }, "andy");
      await harness.service.move("ai", t.id, "ready", "andy");
    }
    const [c, e] = await Promise.all(
      ["AI-3", "AI-5"].map((key) => harness.tracker.getTicketByKey("ai", key)),
    );
    await harness.service.update("ai", c!.id, { urgent: true }, "andy");
    await harness.service.update("ai", e!.id, { urgent: true }, "andy");
    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByText("AI-5");

    expect(keysIn("Up next")).toEqual(["AI-3", "AI-1", "AI-2"]);
    expect(keysIn("Working")).toEqual(["AI-5", "AI-4"]);
    expect(within(card("AI-5")).getByLabelText("Position 1")).toBeTruthy();
    expect((await harness.tracker.getTicket("ai", c!.id))?.upNextRank).toBe(c!.upNextRank);
    expect((await harness.tracker.getTicket("ai", e!.id))?.rank).toBe(e!.rank);
  });
});
