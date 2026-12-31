import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import type { Run } from "@andy/contracts";
import { DEFAULT_ROUTE } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-1472: a task page lists the web searches it made; the ticket page what refine found. */
async function openTask(fields: { webSearchCap: number | null; webSearches: Run["webSearches"] }) {
  const h = renderApp();
  await h.tracker.createProject({ name: "AI", key: "AI" });
  const ticket = await h.service.create("ai", { title: "Pick a bundler" }, "andy");
  const run = await h.runs.create({
    projectId: "ai",
    ticketId: ticket.id,
    step: "refine",
    route: DEFAULT_ROUTE,
    tier: null,
  });
  await h.runs.update(
    run.id,
    {
      status: "succeeded",
      startedAt: "2026-12-31T14:00:00.000Z",
      endedAt: "2026-12-31T14:12:00.000Z",
      ...fields,
    },
    ["queued"],
  );
  await h.router.navigate({ to: `/p/ai/runs/${run.id}` });
  return screen.findByRole("article", { name: "Agent task" }, PAGE_LOAD);
}

describe("web searches on the task page", () => {
  it("GivenATaskThatSearched_WhenOpened_ThenEveryCallIsListedAsPlainTextWithWhatBecameOfIt", async () => {
    const page = await openTask({
      webSearchCap: 2,
      webSearches: {
        calls: [
          { query: "vite 8 node", refused: false, searches: 1 },
          { query: "<b>rolldown</b>", refused: false, searches: 3 },
          { query: "one more", refused: true, searches: 0 },
        ],
        omitted: 4,
      },
    });
    const section = within(page).getByRole("region", { name: "Web searches" });
    const items = within(section).getAllByRole("listitem");
    expect(items.map((li) => li.textContent)).toEqual([
      "vite 8 node",
      "<b>rolldown</b> (3 searches in one call)",
      "one more (refused, over its limit)",
    ]);
    expect(section.textContent).toContain("4 more not listed.");
  });

  it.each([
    [{ calls: [], omitted: 0 }, "None"],
    [null, "Not recorded"],
  ])("GivenSearches%j_WhenOpened_ThenItSays%s", async (webSearches, text) => {
    const page = await openTask({ webSearchCap: 5, webSearches });
    expect(within(page).getByRole("region", { name: "Web searches" }).textContent).toContain(text);
  });

  it("GivenATaskWithoutWebSearch_WhenOpened_ThenNothingShows", async () => {
    const page = await openTask({ webSearchCap: null, webSearches: null });
    expect(within(page).queryByRole("region", { name: "Web searches" })).toBeNull();
  });
});

describe("web findings on the ticket page", () => {
  it("GivenFindings_WhenAndyRemovesThem_ThenTheirSourcesShowedAndTheTicketHasNone", async () => {
    const h = renderApp();
    await h.tracker.createProject({ name: "AI", key: "AI" });
    const ticket = await h.service.create("ai", { title: "Pick a bundler" }, "andy");
    const webFindings = [{ claim: "Vite 8 needs Node 22.", url: "https://vite.dev/guide" }];
    await h.tracker.updateTicket("ai", ticket.id, { fields: { webFindings } }, "system");
    await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
    const panel = await screen.findByRole("dialog", { name: /^AI-1: / }, PAGE_LOAD);

    const section = await within(panel).findByRole("region", { name: "Found on the web" });
    expect(section.textContent).toContain("Vite 8 needs Node 22.");
    const link = within(section).getByRole("link", { name: "vite.dev" });
    expect(link.getAttribute("href")).toBe("https://vite.dev/guide");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    await h.user.click(within(section).getByRole("button", { name: "Remove" }));
    await waitFor(async () =>
      expect((await h.tracker.getTicket("ai", ticket.id))!.webFindings).toBeNull(),
    );
    await waitFor(() =>
      expect(within(panel).queryByRole("region", { name: "Found on the web" })).toBeNull(),
    );
  });
});
