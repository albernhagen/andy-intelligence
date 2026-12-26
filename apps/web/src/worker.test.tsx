import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";
import { workerStatus } from "@/lib/needs-you";

async function boardWithReady(defaultWorker: "me" | "ask") {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI" });
  await harness.tracker.updateProject("ai", { defaultWorker });
  const ticket = await harness.service.create(
    "ai",
    { ...readyStory, title: "Write the parser by hand" },
    "andy",
  );
  await harness.service.move("ai", ticket.id, "ready", "andy");
  return { harness, ticket };
}

describe("worker markers", () => {
  it("GivenAReadyTicketWhoseWorkerIsAndy_WhenTheBoardOpens_ThenTheCardShowsMineAndTheInboxDoesNotListIt", async () => {
    const { harness, ticket } = await boardWithReady("me");

    await harness.router.navigate({ to: "/p/ai" });
    const ready = await screen.findByRole("region", { name: "Working" });
    const card = (await within(ready).findByText(ticket.key)).closest("[data-ticket]");

    expect(within(card as HTMLElement).getByText("Mine")).toBeTruthy();
    expect(within(card as HTMLElement).getByText("Waiting on you")).toBeTruthy();
    expect(within(card as HTMLElement).queryByText("Next")).toBeNull();
    expect((await harness.service.needsYou()).tickets).toEqual([]);

    await harness.router.navigate({ to: "/" });
    expect(screen.queryByText(ticket.title)).toBeNull();
  });

  it("GivenAnAskProject_WhenTheBoardOpens_ThenTheCardNeedsAWorker", async () => {
    const { harness, ticket } = await boardWithReady("ask");

    await harness.router.navigate({ to: "/p/ai" });
    const ready = await screen.findByRole("region", { name: "Working" });
    const card = (await within(ready).findByText(ticket.key)).closest("[data-ticket]");

    expect(within(card as HTMLElement).getByText("Needs a worker")).toBeTruthy();
  });

  it("GivenAMineTicket_WhenAndyPicksAgent_ThenTheWorkerIsStored", async () => {
    const { harness, ticket } = await boardWithReady("me");

    await harness.router.navigate({
      to: "/p/$projectId/t/$ticketRef",
      params: { projectId: "ai", ticketRef: ticket.key },
    });
    // AI-375: the shared worker options (AI-372) plus "Use project default", as option cards.
    const worker = await screen.findByRole("radiogroup", { name: "Worker" });
    const names = within(worker)
      .getAllByRole("radio")
      .map((r) => r.querySelector(".font-medium")?.textContent?.trim());
    expect(names).toEqual(["Agent", "Me", "Use project default"]);
    await harness.user.click(within(worker).getByRole("radio", { name: /^Agent/ }));

    await waitFor(async () =>
      expect((await harness.tracker.getTicket("ai", ticket.id))?.overrides.assignee).toBe("agent"),
    );
  });

  it("GivenAnOverriddenWorker_WhenAndyPicksUseProjectDefault_ThenTheOverrideIsCleared", async () => {
    const { harness, ticket } = await boardWithReady("me");
    await harness.router.navigate({
      to: "/p/$projectId/t/$ticketRef",
      params: { projectId: "ai", ticketRef: ticket.key },
    });
    const worker = await screen.findByRole("radiogroup", { name: "Worker" });
    await harness.user.click(within(worker).getByRole("radio", { name: /^Agent/ }));
    await waitFor(async () =>
      expect((await harness.tracker.getTicket("ai", ticket.id))?.overrides.assignee).toBe("agent"),
    );

    await harness.user.click(within(worker).getByRole("radio", { name: /^Use project default/ }));

    await waitFor(async () =>
      expect(
        (await harness.tracker.getTicket("ai", ticket.id))?.overrides.assignee,
      ).toBeUndefined(),
    );
  });

  it("GivenASessionHoldsTheTicket_WhenAndyHandsItBack_ThenTheAgentIsTheWorker", async () => {
    const { harness, ticket } = await boardWithReady("me");
    await harness.service.setWorker("ai", ticket.id, "session", "andy");
    await harness.router.navigate({
      to: "/p/$projectId/t/$ticketRef",
      params: { projectId: "ai", ticketRef: ticket.key },
    });

    // AI-1267: the session shows read-only beside Andy's picks, and the ticket isn't his.
    const worker = await screen.findByRole("radiogroup", { name: "Worker" });
    const session = within(worker).getByRole("radio", { name: /^A session/ });
    expect(session.getAttribute("aria-checked")).toBe("true");
    expect(session.hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("Waiting on you")).toBeNull();
    await harness.user.click(screen.getByRole("button", { name: "Hand back to the agent" }));

    await waitFor(async () =>
      expect((await harness.tracker.getTicket("ai", ticket.id))?.overrides.assignee).toBe("agent"),
    );
  });
});

describe("workerStatus", () => {
  it("GivenASessionHeldTicket_WhenRead_ThenItIsNotMineOrWaiting", () => {
    expect(workerStatus("session", "in_progress", "feature")).toEqual({
      mine: false,
      waiting: false,
      needsWorker: false,
    });
  });

  it("GivenAMineTicketInBacklog_WhenRead_ThenItIsMineButNotWaiting", () => {
    expect(workerStatus("me", "backlog", "feature")).toEqual({
      mine: true,
      waiting: false,
      needsWorker: false,
    });
  });

  it("GivenADoneOrEpicTicket_WhenRead_ThenItDoesNotNeedAWorker", () => {
    expect(workerStatus("ask", "done", "feature").needsWorker).toBe(false);
    expect(workerStatus("ask", "ready", "epic").needsWorker).toBe(false);
  });
});
