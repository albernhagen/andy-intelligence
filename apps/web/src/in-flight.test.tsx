import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { PAGE_LOAD, readyStory, renderApp } from "@/test/harness";

/**
 * The in-flight view (ADR-0080): a running build's branch and touches on its ticket's agent task
 * row (the board's box was removed, AI-342), and the overlap reason on a ticket's status line.
 */
describe("in-flight view", () => {
  async function withBuildInFlight() {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    const building = await harness.service.create(
      "ai",
      { ...readyStory, touches: ["packages/domain/**/run*.ts"] },
      "andy",
    );
    const run = await harness.runs.create({
      projectId: "ai",
      ticketId: building.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
      prompt: "x",
      maxTurns: 1,
      // The run holds the ticket's touches plus its approved plan's files (`runTouches`).
      touches: ["packages/domain/**/run*.ts", "apps/web/src/plan-file.ts"],
      reservedAdr: 83,
    });
    return { harness, building, run };
  }

  it("GivenABuildInFlight_WhenItsTicketPanelOpens_ThenItsAgentTaskShowsBranchTouchesAndAdr", async () => {
    const { harness, building, run } = await withBuildInFlight();
    await harness.router.navigate({ to: `/p/ai/t/${building.key}` });

    const activity = await screen.findByRole("region", { name: "Activity" }, PAGE_LOAD);
    expect(
      await within(activity).findByText(`branch agent/${building.key}/${run.id}`),
    ).toBeTruthy();
    expect(
      within(activity).getByText(
        "Touches: packages/domain/**/run*.ts, apps/web/src/plan-file.ts · ADR-0083 reserved",
      ),
    ).toBeTruthy();
  });

  it("GivenABuildInFlight_WhenTheBoardOpens_ThenThereIsNoInFlightBox", async () => {
    const { harness, building } = await withBuildInFlight();
    await harness.router.navigate({ to: "/p/ai" });

    await screen.findByRole("link", { name: new RegExp(building.key) }, PAGE_LOAD);
    expect(screen.queryByRole("region", { name: "In flight" })).toBeNull();
  });

  it("GivenAReadyTicketOverlappingTheBuild_WhenItsPanelOpens_ThenTheStatusSaysWhichTicketItWaitsOn", async () => {
    const { harness, building } = await withBuildInFlight();
    const waiting = await harness.service.create(
      "ai",
      { ...readyStory, title: "Waiting", touches: ["packages/domain/src/runs.ts"] },
      "andy",
    );
    await harness.tracker.updateTicket(
      "ai",
      waiting.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    await harness.router.navigate({ to: `/p/ai/t/${waiting.key}` });
    const status = await screen.findByRole("status", { name: "Status" });
    await within(status).findByText(`Waiting: overlaps ${building.key} in flight`);
  });

  // AI-902: Board → In flight lists tasks, in-review PRs and the Ready tickets waiting to start.
  it("GivenABuildInFlight_WhenBoardInFlightOpens_ThenItsTaskLinksToTheTaskPage", async () => {
    const { harness, building, run } = await withBuildInFlight();
    await harness.router.navigate({ to: "/p/ai/board/in-flight" });

    const tasks = await screen.findByRole("region", { name: "Agent tasks" }, PAGE_LOAD);
    await within(tasks).findByRole("link", { name: new RegExp(building.key) });
    const task = within(tasks).getByRole("link", { name: /^Build queued/ });
    expect(task.getAttribute("href")).toBe(`/p/ai/runs/${run.id}`);
    expect(screen.getByRole("link", { name: /^In flight/, current: "page" })).toBeTruthy();
  });

  // AI-958: the In flight tab counts running agent tasks on every Board view.
  it("GivenABuildInFlight_WhenTheBoardOpens_ThenTheInFlightTabCountsIt", async () => {
    const { harness } = await withBuildInFlight();
    await harness.router.navigate({ to: "/p/ai" });

    const views = await screen.findByRole("navigation", { name: "Board views" }, PAGE_LOAD);
    const tab = within(views).getByRole("link", { name: /^In flight/ });
    const count = await within(tab).findByTitle("1 agent task running");
    expect(count.textContent).toBe("1 running");
  });

  it("GivenNothingRunning_WhenTheBoardOpens_ThenTheInFlightTabHasNoCount", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await harness.router.navigate({ to: "/p/ai" });

    const views = await screen.findByRole("navigation", { name: "Board views" }, PAGE_LOAD);
    const tab = within(views).getByRole("link", { name: /^In flight/ });
    expect(tab.textContent).toBe("In flight");
  });

  it("GivenAReadyTicket_WhenBoardInFlightOpens_ThenItIsListedWaitingToStart", async () => {
    const { harness } = await withBuildInFlight();
    const waiting = await harness.service.create(
      "ai",
      { ...readyStory, title: "Next one" },
      "andy",
    );
    await harness.tracker.updateTicket(
      "ai",
      waiting.id,
      { stage: { to: "ready", forced: false, reason: null } },
      "andy",
    );
    await harness.router.navigate({ to: "/p/ai/board/in-flight" });

    const queue = await screen.findByRole("region", { name: "Waiting to start" }, PAGE_LOAD);
    await within(queue).findByRole("link", { name: new RegExp(`${waiting.key}.*Next one`) });
    expect(screen.getByRole("region", { name: "Pull requests" })).toBeTruthy();
  });

  // AI-1002: the leases dispatch checks are listed, so a stall shows who holds which files.
  it("GivenNoFileLease_WhenBoardInFlightOpens_ThenTheLeasesListSaysNone", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await harness.router.navigate({ to: "/p/ai/board/in-flight" });

    const leases = await screen.findByRole("region", { name: "File leases" }, PAGE_LOAD);
    expect(within(leases).getByText("No ticket holds a file lease.")).toBeTruthy();
  });

  it("GivenAllProjects_WhenInFlightOpens_ThenItAsksForAProject", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await harness.router.navigate({ to: "/all/board/in-flight" });

    await screen.findByText(/In flight shows one project/, undefined, PAGE_LOAD);
    await waitFor(() => {
      const hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
      expect(hrefs).toContain("/p/ai/board/in-flight");
    }, PAGE_LOAD);
  });

  it("GivenAnInReviewPrWithAFixRunning_WhenBoardInFlightOpens_ThenItsRowLinksThePrTicketAndFix", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    const t = await harness.service.create("ai", { title: "Lanes" }, "andy");
    await harness.tracker.updateTicket(
      "ai",
      t.id,
      { stage: { to: "ready_for_review", forced: true, reason: null } },
      "andy",
    );
    const url = "https://github.com/a/b/pull/70";
    await harness.tracker.linkPullRequest("ai", t.id, { number: 70, url, state: "open" }, "system");
    const route = {
      harness: "claude-code" as const,
      provider: "claude-sub" as const,
      model: "opus",
    };
    const build = await harness.runs.create({
      projectId: "ai",
      ticketId: t.id,
      step: "build",
      route,
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    await harness.runs.update(
      build.id,
      {
        status: "succeeded",
        links: { pullRequest: url },
        mergeVerdict: "wait",
        verdictReasons: ["gate_not_clean"],
        gateReasons: ["checks_failed"],
      },
      ["queued"],
    );
    const fix = await harness.runs.create({
      projectId: "ai",
      ticketId: t.id,
      step: "fix",
      route,
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    await harness.runs.update(fix.id, { status: "running" }, ["queued"]);

    await harness.router.navigate({ to: "/p/ai/board/in-flight" });
    const prs = await screen.findByRole("region", { name: "Pull requests" }, PAGE_LOAD);
    expect(await within(prs).findByText("fix running (checks failed)")).toBeTruthy();
    expect(within(prs).getByRole("link", { name: "PR #70" }).getAttribute("href")).toBe(url);
    expect(within(prs).getByRole("link", { name: new RegExp(`${t.key}.*Lanes`) })).toBeTruthy();
    expect(within(prs).getByRole("link", { name: "Open task" }).getAttribute("href")).toBe(
      `/p/ai/runs/${fix.id}`,
    );
  });
});
