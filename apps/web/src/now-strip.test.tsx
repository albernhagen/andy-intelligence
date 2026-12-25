import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/** AI-545: the inbox's Now strip: tasks running, tickets stuck, shipped today, each a link. */

const ROUTE = { harness: "claude-code", provider: "claude-sub", model: "opus" } as const;

describe("Now strip", () => {
  it("GivenARunningTaskAndATicketDoneToday_WhenTheInboxOpens_ThenTheStripLinksToTheTaskAndTheTicket", async () => {
    const h = renderApp();
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const building = await h.tracker.createTicket("ai", { title: "Build it" }, "andy");
    const run = await h.runs.create({
      projectId: "ai",
      ticketId: building.id,
      step: "build",
      route: ROUTE,
      tier: null,
    });
    const shipped = await h.tracker.createTicket("ai", { title: "Shipped it" }, "andy");
    await h.service.move("ai", shipped.id, "done", "andy", { force: true });
    await h.router.navigate({ href: "/p/ai/inbox" });

    const strip = await screen.findByRole("region", { name: "Now" });
    const running = within(strip).getByRole("region", { name: "Running" });
    expect(within(running).getByRole("heading").textContent).toBe("Running 1In flight");
    // AI-902: the Running group links to Board → In flight.
    expect(within(running).getByRole("link", { name: "In flight" }).getAttribute("href")).toMatch(
      /\/board\/in-flight$/,
    );
    expect(within(running).getByRole("link", { name: /AI-1/ }).getAttribute("href")).toBe(
      "/p/ai/t/AI-1",
    );
    expect(
      within(running)
        .getByRole("link", { name: /^Build queued/ })
        .getAttribute("href"),
    ).toBe(`/p/ai/runs/${run.id}`);
    const today = within(strip).getByRole("region", { name: "Shipped today" });
    expect(within(today).getByRole("link", { name: /AI-2/ }).getAttribute("href")).toBe(
      "/p/ai/t/AI-2",
    );
    expect(within(today).getByText("done")).toBeTruthy();
    expect(
      within(within(strip).getByRole("region", { name: "Stuck" })).getByText("None"),
    ).toBeTruthy();
  });

  // AI-1246: a task past its time cap is stuck, with why and a Restart on its ticket.
  it("GivenATaskPastItsTimeCap_WhenTheInboxOpens_ThenStuckSaysWhyAndOffersARestart", async () => {
    const h = renderApp();
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const ticket = await h.tracker.createTicket("ai", { title: "Refine it" }, "andy");
    await h.runs.create({
      projectId: "ai",
      ticketId: ticket.id,
      step: "refine",
      route: ROUTE,
      tier: null,
      deadline: new Date(Date.now() - 60_000).toISOString(),
    });
    await h.router.navigate({ href: "/p/ai/inbox" });

    const strip = await screen.findByRole("region", { name: "Now" });
    expect(
      within(within(strip).getByRole("region", { name: "Running" })).getByText("None"),
    ).toBeTruthy();
    const stuck = within(strip).getByRole("region", { name: "Stuck" });
    expect(within(stuck).getByText(/refine task ran past its time cap/)).toBeTruthy();
    expect(within(stuck).getByRole("link", { name: "Restart" }).getAttribute("href")).toBe(
      "/p/ai/t/AI-1",
    );
  });

  it("GivenNothingHappening_WhenTheInboxOpens_ThenTheStripIsOneLine", async () => {
    const h = renderApp();
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.router.navigate({ href: "/p/ai/inbox" });

    expect((await screen.findByRole("region", { name: "Now" })).textContent).toBe(
      "Now: nothing running, nothing stuck, nothing shipped yet today.",
    );
  });
});
