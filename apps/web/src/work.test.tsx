import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import type { Run } from "@andy/contracts";
import { renderApp } from "@/test/harness";
import { prWaitProjectIds } from "@/pages/WorkPage";

/** Work across projects (AI-198): one fixed view's open tickets, grouped by project. */
async function seeded(path: string) {
  const harness = renderApp();
  const { service, tracker } = harness;
  await tracker.createProject({ name: "Ops", key: "OPS" });
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  const asked = await service.create("ai", { title: "Pick a lane" }, "andy");
  await service.setWorker("ai", asked.id, "agent", "andy");
  await service.ask("ai", asked.id, { text: "Which lane?" }, "andy");
  const blocked = await service.create(
    "ai",
    { title: "Waits on the lane", blockedBy: [asked.key] },
    "andy",
  );
  await service.setWorker("ai", blocked.id, "agent", "andy");
  const flagged = await service.create("ops", { title: "Rotate the key" }, "andy");
  await service.setWorker("ops", flagged.id, "agent", "andy");
  await service.ask("ops", flagged.id, { text: "Which key?" }, "andy");
  await harness.router.navigate({ href: path });
  await screen.findByRole("group", { name: "Work view" });
  return harness;
}

const rows = () =>
  [...document.querySelectorAll("li[data-ticket]")].map((el) => el.getAttribute("data-ticket"));
const chip = (name: RegExp) => screen.getByRole("button", { name });

describe("work across projects", () => {
  it("GivenTwoProjects_WhenWorkOpensUnderAllProjects_ThenAgentTicketsAreListedByProject", async () => {
    await seeded("/all/board/list");

    expect(chip(/^Assigned to agents 3$/).getAttribute("aria-pressed")).toBe("true");
    const group = screen.getByRole("group", { name: "Work view" });
    expect(within(group).queryByRole("button", { name: /^All/ })).toBeNull();
    // AI-545: Needs you is the inbox's; Work links there and counts tasks running apart.
    expect(within(group).queryByRole("button", { name: /^Needs you/ })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Needs you: open the inbox" }).getAttribute("href"),
    ).toBe("/all/inbox");
    expect(screen.getByText("Tasks running now").textContent).toBe("Tasks running now 0");
    const ai = await screen.findByRole("region", { name: "Andy Intelligence" });
    expect(within(ai).getByRole("heading").textContent).toBe("Andy Intelligence · 2");
    expect(within(ai).getByRole("link", { name: "Pick a lane" })).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Ops" })).getByText("1 question"),
    ).toBeTruthy();
    expect(rows()).toEqual(["AI-1", "AI-2", "OPS-1"]);
  });

  it("GivenTheList_WhenAnotherChipIsPicked_ThenTheListAndTheUrlChange", async () => {
    const harness = await seeded("/all/board/list");
    await waitFor(() => expect(rows()).toHaveLength(3));

    await harness.user.click(chip(/^Blocked/));

    await waitFor(() => expect(rows()).toEqual(["AI-2"]));
    expect(harness.router.state.location.search).toEqual({ view: "blocked" });
    expect(screen.getByText("Blocked by AI-1")).toBeTruthy();
  });

  it("GivenOneProjectAndAnOldNeedsMeLink_WhenItsWorkOpens_ThenItsAgentTicketsShowAndTheInboxIsLinked", async () => {
    await seeded("/p/ops/board/list?view=needs-me");

    await waitFor(() => expect(rows()).toEqual(["OPS-1"]));
    expect(screen.queryByRole("heading", { name: /^Ops/ })).toBeNull();
    expect(chip(/^Assigned to agents/).getAttribute("aria-pressed")).toBe("true");
    expect(
      screen.getByRole("link", { name: "Needs you: open the inbox" }).getAttribute("href"),
    ).toBe("/p/ops/inbox");
  });

  it("GivenARow_WhenItsTitleIsClicked_ThenTheTicketOpensInItsProject", async () => {
    const harness = await seeded("/all/board/list");

    await harness.user.click(await screen.findByRole("link", { name: "Rotate the key" }));

    await waitFor(() => expect(harness.router.state.location.pathname).toBe("/p/ops/t/OPS-1"));
  });

  it("GivenAnEmptyView_WhenPicked_ThenItSaysSo", async () => {
    await seeded("/all/board/list?view=mine");

    expect(await screen.findByText("Nothing in Mine.")).toBeTruthy();
  });

  it("GivenAProjectScope_WhenTheBoardViewsShow_ThenListLinksToThatProjectsList", async () => {
    await seeded("/p/ai/board/list");

    const views = await screen.findByRole("navigation", { name: "Board views" });
    const link = within(views).getByRole("link", { name: "List" });
    expect(link.getAttribute("href")).toBe("/p/ai/board/list");
    expect(link.getAttribute("aria-current")).toBe("page");
  });
});

/** AI-1308: a List row's PR badge says what the PR waits on, as the Stages card does. */
describe("work list PR waits", () => {
  async function inReviewPr(verdictReasons: Run["verdictReasons"]) {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await harness.service.create("ai", { title: "Lanes" }, "andy");
    await harness.service.setWorker("ai", t.id, "agent", "andy");
    await harness.tracker.updateTicket(
      "ai",
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const url = "https://github.com/a/b/pull/70";
    await harness.tracker.linkPullRequest("ai", t.id, { number: 70, url, state: "open" }, "system");
    const run = await harness.runs.create({
      projectId: "ai",
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    await harness.runs.update(
      run.id,
      { status: "succeeded", links: { pullRequest: url }, mergeVerdict: "wait", verdictReasons },
      ["queued"],
    );
    await harness.router.navigate({ href: "/all/board/list" });
    await screen.findByRole("group", { name: "Work view" });
    return harness;
  }

  it("GivenAnInReviewPrLeftForAndysMerge_WhenTheListLoads_ThenTheRowSaysNeedsYouAndTheWait", async () => {
    await inReviewPr(["kept_path"]);

    const row = await waitFor(() => {
      const el = document.querySelector('li[data-ticket="AI-1"]') as HTMLElement;
      expect(el).toBeTruthy();
      return el;
    });
    expect(
      await within(row).findByText("PR #70 · waits for your merge (owner-merge file)"),
    ).toBeTruthy();
    expect(within(row).getByText("Needs you")).toBeTruthy();
  });
});

describe("work list PR wait cap", () => {
  it("GivenManyProjectsWithReviewRows_WhenPicking_ThenOnlyTheFirstCapAndOnlyReviewProjects", () => {
    const projects = [
      { id: "a", tickets: [{ stage: "ready" }] },
      { id: "b", tickets: [{ stage: "ready_for_review" }] },
      { id: "c", tickets: [{ stage: "ready_for_review" }] },
      { id: "d", tickets: [{ stage: "ready_for_review" }] },
    ];
    expect([...prWaitProjectIds(projects, 2)]).toEqual(["b", "c"]);
  });
});
