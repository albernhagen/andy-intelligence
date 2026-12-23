import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";

/** AI-1150 (ADR-0519): Andy's urgent mark on the board card, the ticket page and the New dialog. */

// The New dialog's Start step (Radix RadioGroup) measures itself.
stubResizeObserver();

/** The card keys a board column shows, top to bottom. */
const keysIn = (lane: string) =>
  Array.from(
    screen.getByRole("region", { name: lane }).querySelectorAll<HTMLElement>("a[data-ticket]"),
  ).map((a) => a.dataset.ticket);

async function boardWith(titles: string[], { upNext = false, ready = false } = {}) {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI" });
  const tickets = [];
  for (const title of titles) {
    const t = await harness.service.create("ai", { title }, "andy", { upNext });
    if (ready) await harness.service.move("ai", t.id, "ready", "andy", { force: true });
    tickets.push(t);
  }
  return { harness, tickets };
}

const open = async (harness: ReturnType<typeof renderApp>) => {
  await harness.router.navigate({ to: "/p/ai" });
  await screen.findByRole("region", { name: "Up next" }, PAGE_LOAD);
};

describe("urgent mark (AI-1150)", () => {
  it("GivenAnUrgentTicketLowerInUpNext_WhenTheBoardShows_ThenItIsListedFirstWithAnUrgentMarker", async () => {
    const { harness, tickets } = await boardWith(["First", "Second"], { upNext: true });
    const before = await harness.tracker.getTicket("ai", tickets[1]!.id);
    await harness.service.update("ai", tickets[1]!.id, { urgent: true }, "andy");

    await open(harness);

    await waitFor(() => expect(keysIn("Up next")).toEqual(["AI-2", "AI-1"]));
    const card = screen.getByRole("link", { name: /AI-2/ });
    expect(within(card).getByText("Urgent")).toBeTruthy();
    // No rank was written: the stored order is unchanged.
    const after = await harness.tracker.getTicket("ai", tickets[1]!.id);
    expect([after?.rank, after?.upNextRank]).toEqual([before?.rank, before?.upNextRank]);
  });

  it("GivenAnUrgentTicketLowerInReady_WhenTheBoardShows_ThenItIsListedFirstInWorking", async () => {
    const { harness, tickets } = await boardWith(["First", "Second"], { ready: true });
    await harness.service.update("ai", tickets[1]!.id, { urgent: true }, "andy");

    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByRole("region", { name: "Working" }, PAGE_LOAD);

    await waitFor(() => expect(keysIn("Working")).toEqual(["AI-2", "AI-1"]));
  });

  it("GivenACard_WhenAndyMarksItUrgentAndClearsIt_ThenEachChangeIsSavedAndShown", async () => {
    const { harness, tickets } = await boardWith(["Hot"], { upNext: true });
    await open(harness);

    await harness.user.click(await screen.findByRole("button", { name: "Mark AI-1 urgent" }));

    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", tickets[0]!.id))?.urgent)
      .toBe(true);
    const card = screen.getByRole("link", { name: /AI-1/ });
    expect(await within(card).findByText("Urgent")).toBeTruthy();

    await harness.user.click(
      await screen.findByRole("button", { name: "Clear the urgent mark on AI-1" }),
    );
    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", tickets[0]!.id))?.urgent)
      .toBe(false);
  });

  it("GivenATicketPage_WhenAndyTurnsOnUrgent_ThenItIsSavedAndItsHistoryNamesWhoChangedIt", async () => {
    const { harness, tickets } = await boardWith(["Hot"]);
    await harness.router.navigate({ to: "/p/ai/t/AI-1" });
    const panel = await screen.findByRole("dialog", { name: /^AI-1: / }, PAGE_LOAD);

    await harness.user.click(within(panel).getByRole("switch", { name: /Urgent/ }));

    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", tickets[0]!.id))?.urgent)
      .toBe(true);
    const events = await harness.tracker.listEvents("ai", tickets[0]!.id);
    const marked = events.find(
      (e) => e.kind === "fields_changed" && "urgent" in (e.data.diff as object),
    );
    expect(marked?.actor).toMatch(/^(andy|user:)/);
  });

  it("GivenTheNewTicketDialog_WhenAndyTurnsOnUrgentAndSaves_ThenTheTicketIsCreatedUrgent", async () => {
    const harness = renderApp("/p/ai", { githubConnected: true });
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await screen.findByRole("heading", { name: /Board/ }, PAGE_LOAD);
    await harness.user.click(screen.getByRole("button", { name: /^New\b/ }));
    const describeForm = await screen.findByRole("form", { name: "Describe the work" });
    await harness.user.type(
      within(describeForm).getByLabelText("What do you want done?"),
      "Fix the login",
    );
    await harness.user.click(within(describeForm).getByRole("button", { name: "Continue" }));
    const form = await screen.findByRole("form", { name: "New ticket" });

    await harness.user.click(within(form).getByRole("switch", { name: /Urgent/ }));
    await harness.user.click(within(form).getByRole("button", { name: "Save to Ideas" }));

    await expect
      .poll(async () => (await harness.tracker.listTickets("ai")).map((t) => t.urgent))
      .toEqual([true]);
  });
});
