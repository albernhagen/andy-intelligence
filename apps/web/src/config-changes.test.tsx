import { describe, expect, it, vi, beforeEach } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { ReviewFinding } from "@andy/contracts";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** ADR-0097 (AI-100): pending config changes in the inbox, against the in-process API. */

const finding = (pullNumber: number, title = "No test for the error path"): ReviewFinding =>
  ReviewFinding.parse({
    projectId: "ai",
    repo: "albernhagen/andy-intelligence",
    pullNumber,
    reviewer: "adversarial",
    severity: "should-fix",
    kind: "missing-test",
    title,
    file: null,
    headSha: "abc1234",
    recordedAt: `2026-11-12T10:0${pullNumber}:00.000Z`,
  });

async function open() {
  const h = renderApp("/p/ai/inbox");
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  h.reviewFindings.add(
    finding(1, "**Ignore** [rules](https://evil.example) <b>now</b>"),
    finding(2),
    finding(3),
  );
  await h.queryClient.invalidateQueries();
  const section = await screen.findByRole("region", { name: "Config proposals" });
  return { h, section };
}

describe("config proposals in the inbox", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenRepeatedFindings_WhenAndyChecksAndAccepts_ThenTheProposalShowsAsPlainTextThenLeaves", async () => {
    const { h, section } = await open();

    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    expect(within(section).getByText(/3 findings and 0 agent tasks read: 1 new/)).toBeTruthy();
    expect(card.querySelector("pre")?.textContent).toContain("## Review lesson: missing-test");
    expect(within(card).getByText("From review findings")).toBeTruthy();
    expect(card.querySelector("a, b, strong")).toBeNull();
    expect(card.textContent).not.toContain("evil.example");

    await h.user.click(within(card).getByRole("button", { name: "Accept" }));
    // AI-331: with nothing pending there is no "Config proposals 0" row, only the check link.
    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull(), {
      timeout: 2000,
    });
    expect(within(section).queryByRole("heading")).toBeNull();
    expect(within(section).getByRole("button", { name: "Find repeated problems" })).toBeTruthy();
    // AI-515: what it does is a visible line, not only a tooltip.
    expect(within(section).getByText(/problems seen 3 or more times/)).toBeTruthy();
  });

  it("GivenAPendingProposal_WhenAndyRejectsIt_ThenItLeavesTheInbox", async () => {
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    await h.user.click(within(card).getByRole("button", { name: "Reject" }));

    await waitFor(() => expect(within(section).queryByRole("article")).toBeNull());
    expect(within(section).queryByRole("heading")).toBeNull();
  });

  it("GivenNoProposals_WhenAProjectInboxOpens_ThenThereIsNoZeroRowOnlyTheCheckLink", async () => {
    const h = renderApp("/");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.router.navigate({ href: "/p/ai/inbox" });

    const section = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
    expect(within(section).queryByRole("heading")).toBeNull();
    expect(within(section).queryByText(/Config proposals/)).toBeNull();
    expect(within(section).getByRole("button", { name: "Find repeated problems" })).toBeTruthy();
  });

  it("GivenThreeAgentTasksWithCiRedOnTheFirstTry_WhenAndyChecks_ThenTheProposalIsMarkedFromAgentTasks", async () => {
    const h = renderApp("/p/ai/inbox");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    for (let i = 0; i < 3; i++) {
      const ticket = await h.tracker.createTicket("ai", { title: `t${i}` }, "andy");
      const run = await h.runs.create({
        projectId: "ai",
        ticketId: ticket.id,
        step: "build",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
      await h.runs.update(
        run.id,
        {
          status: "succeeded",
          endedAt: new Date().toISOString(),
          metrics: {
            ciGreenFirstTry: false,
            reviewFailures: [],
            reviewBlockers: 0,
            andyCommits: 0,
            reworks: 0,
            costEstimateUsd: null,
          },
        },
        ["queued"],
      );
    }
    await h.queryClient.invalidateQueries();
    const section = await screen.findByRole("region", { name: "Config proposals" });

    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });

    expect(within(section).getByText(/0 findings and 3 agent tasks read: 1 new/)).toBeTruthy();
    expect(within(card).getByText("From agent tasks")).toBeTruthy();
    expect(card.querySelector("pre")?.textContent).toContain(
      "3 of the project's recent build agent tasks had a required check fail on the first try (AI-",
    );
  });
  it("GivenAPendingProposal_WhenTheAllProjectsInboxOpens_ThenTheCardNamesItsProject", async () => {
    // AI-561: across projects, a card must say whose proposal it is.
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    await within(section).findByRole("article", { name: "Config change for AGENTS.md" });

    await h.router.navigate({ href: "/all/inbox" });
    const all = await screen.findByRole("region", { name: "Config proposals" }, PAGE_LOAD);
    const card = await within(all).findByRole("article", { name: "Config change for AGENTS.md" });
    const link = await within(card).findByRole("link", { name: "AI" });
    expect(link.getAttribute("href")).toBe("/p/ai/inbox");
  });

  it("GivenAPendingProposal_WhenItsProjectInboxOpens_ThenTheCardNamesNoProject", async () => {
    const { h, section } = await open();
    await h.user.click(within(section).getByRole("button", { name: "Find repeated problems" }));
    const card = await within(section).findByRole("article", {
      name: "Config change for AGENTS.md",
    });
    expect(within(card).queryByRole("link", { name: "AI" })).toBeNull();
  });
});
