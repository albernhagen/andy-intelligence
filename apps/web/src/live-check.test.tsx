import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { readLabel } from "@/components/tickets/LiveCheckReads";

/** AI-1468: the ticket page says a ticket is a live check, lists its reads and can unmark it. */
async function openTicket(liveCheck: boolean) {
  const h = renderApp();
  await h.tracker.createProject({ name: "AI", key: "AI" });
  const ticket = await h.service.create("ai", { title: "Check the push" }, "andy");
  if (liveCheck) {
    const reads = [{ kind: "ticket" as const, project: "AI", id: "AI-9" }];
    await h.tracker.updateTicket("ai", ticket.id, { fields: { liveCheck: { reads } } }, "system");
  }
  await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
  const panel = await screen.findByRole("dialog", { name: /^AI-1: / }, PAGE_LOAD);
  return { h, ticket, panel };
}

describe("a live check on the ticket page", () => {
  it("GivenALiveCheck_WhenAndyMakesItABuild_ThenTheMarkIsGoneAndTheStartIsABuildAgain", async () => {
    const { h, ticket, panel } = await openTicket(true);
    const section = await within(panel).findByRole("region", { name: "Live check" });
    expect(within(section).getByText(/Ticket AI-9/)).toBeTruthy();
    expect(await within(panel).findByRole("button", { name: "Start live check" })).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "Start build task" })).toBeNull();

    await h.user.click(within(section).getByRole("button", { name: "Make it a build" }));

    await waitFor(async () =>
      expect((await h.tracker.getTicket("ai", ticket.id))!.liveCheck).toBeNull(),
    );
    expect(await within(panel).findByRole("button", { name: "Start build task" })).toBeTruthy();
    expect(within(panel).queryByRole("region", { name: "Live check" })).toBeNull();
  });

  it("GivenAnyOtherTicket_WhenOpened_ThenNothingAboutLiveChecksShows", async () => {
    const { panel } = await openTicket(false);
    expect(await within(panel).findByRole("button", { name: "Start build task" })).toBeTruthy();
    expect(within(panel).queryByRole("region", { name: "Live check" })).toBeNull();
  });

  it.each([
    ["pull_request", "7", "Pull request #7 of AI"],
    ["workflow_run", "55", "Workflow run 55 of AI"],
    ["agent_task", "run-1", "Agent task run-1 of AI"],
  ] as const)("GivenARead%s_WhenLabelled_ThenItNamesIt", (kind, id, label) => {
    expect(readLabel({ kind, project: "AI", id })).toBe(label);
  });
});
