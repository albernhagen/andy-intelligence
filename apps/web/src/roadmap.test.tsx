import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { InMemoryWorkTracker, type Stage } from "@andy/contracts";
import { syncEpicStages } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/**
 * Roadmap (AI-202: M4.26): milestones in order with status and progress, expanding to their
 * epics; parked ones marked by their Parked label, done ones compact, epics with no milestone last.
 */

/** No write path sets an epic's milestone before AI-304, so this tracker reports it by key. */
function trackerWithMilestones(milestoneOfKey: ReadonlyMap<string, string>) {
  return new Proxy(new InMemoryWorkTracker(), {
    get(target, prop, receiver) {
      if (prop === "listTickets") {
        return async (...args: Parameters<InMemoryWorkTracker["listTickets"]>) =>
          (await target.listTickets(...args)).map((t) => ({
            ...t,
            milestoneId: milestoneOfKey.get(t.key) ?? null,
          }));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function seeded(
  path: string,
  extra?: (h: ReturnType<typeof renderApp>, epics: { hosting: { id: string } }) => Promise<void>,
) {
  const milestoneOfKey = new Map<string, string>();
  const harness = renderApp("/", { tracker: trackerWithMilestones(milestoneOfKey) });
  const { tracker, milestones } = harness;
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await tracker.createProject({ name: "Ops", key: "OPS" });
  const milestone = (id: string, order: number, name: string, status: string) =>
    milestones.create({
      id,
      projectId: "ai",
      name,
      outcome: `${name} works`,
      order,
      status: status as "approved" | "parked" | "not_reviewed",
      createdAt: "2026-11-21T00:00:00.000Z",
      updatedAt: "2026-11-21T00:00:00.000Z",
    });
  await milestone("m3", 3, "M3: Mobile", "parked");
  await milestone("m1", 1, "M1: First flow", "approved");
  await milestone("m2", 2, "M2: Self-hosting", "not_reviewed");
  // Written as the app writes (ADR-0164): each epic's stage follows its tickets.
  const synced = syncEpicStages(tracker);
  const epic = (title: string) => synced.createTicket("ai", { title, type: "epic" }, "andy");
  const at = (id: string, to: Stage) =>
    synced.updateTicket("ai", id, { stage: { to, forced: true, reason: null } }, "andy");
  const done = await epic("First flow");
  const hosting = await epic("Builds itself");
  const mobile = await epic("Phone app");
  const loose = await epic("Parallel work");
  const shipped = await synced.createTicket("ai", { title: "Shipped", parentId: done.id }, "andy");
  await at(shipped.id, "done");
  const child = await synced.createTicket(
    "ai",
    { title: "Runs a PR", parentId: hosting.id },
    "andy",
  );
  await at(child.id, "ready_for_review");
  await synced.createTicket("ai", { title: "Merges a PR", parentId: hosting.id }, "andy");
  milestoneOfKey.set(done.key, "m1");
  milestoneOfKey.set(hosting.key, "m2");
  milestoneOfKey.set(mobile.key, "m3");
  await extra?.(harness, { hosting });
  await harness.router.navigate({ href: path });
  await screen.findByRole("heading", { name: "Plan" }, PAGE_LOAD);
  return { harness, done, hosting, mobile, loose };
}

const milestoneRows = () =>
  [...document.querySelectorAll("li[data-milestone]")].map((el) => [
    el.getAttribute("data-milestone"),
    el.getAttribute("data-status"),
  ]);
const row = (name: RegExp) => screen.getByRole("button", { name });

describe("roadmap", () => {
  it("GivenMilestones_WhenRoadmapOpens_ThenOneRowEachInOrderWithStatusAndProgress", async () => {
    await seeded("/p/ai/milestones");

    await waitFor(() =>
      expect(milestoneRows()).toEqual([
        ["m1", "done"],
        ["m2", "not_reviewed"],
        ["m3", "parked"],
      ]),
    );
    const hosting = row(/^M2: Self-hosting/);
    // AI-621: one compact menu, its trigger naming the status.
    expect(
      screen.getByRole("button", { name: "Status of M2: Self-hosting: Not reviewed" }),
    ).toBeTruthy();
    expect(within(hosting).getByText("0 of 2 done")).toBeTruthy();
    expect(within(hosting).getByText("1 in review")).toBeTruthy();
    expect(within(row(/^M1: First flow/)).getByText("Done")).toBeTruthy();
  });

  it("GivenAParkedMilestone_WhenShown_ThenItsRowIsNotDimmed", async () => {
    await seeded("/p/ai/milestones");

    const parked = (await screen.findByText("M3: Mobile")).closest("li")!;
    // AI-1254: parked is shown by its label, never by dimming (opacity breaks AA text contrast).
    expect(parked.className).not.toContain("opacity");
    expect(within(parked).getByText("Parked")).toBeTruthy();
  });

  it("GivenAMilestone_WhenExpanded_ThenItsEpicsShowWithProgressAndOpenTheEpic", async () => {
    const { harness, hosting } = await seeded("/p/ai/milestones");

    await harness.user.click(await screen.findByRole("button", { name: /^M2: Self-hosting/ }));

    const epic = await screen.findByRole("link", { name: new RegExp(hosting.key) });
    const item = epic.closest("li")!;
    expect(within(item).getByText("In progress")).toBeTruthy();
    expect(within(item).getByText("0 of 2 done")).toBeTruthy();
    await harness.user.click(epic);
    await waitFor(() =>
      expect(harness.router.state.location.pathname).toBe(`/p/ai/t/${hosting.key}`),
    );
  });

  it("GivenAnEpicWithNoMilestone_WhenShown_ThenItIsUnderNoMilestone", async () => {
    const { loose } = await seeded("/p/ai/milestones");

    const section = await screen.findByRole("region", { name: "No milestone" });
    expect(within(section).getByRole("link", { name: new RegExp(loose.key) })).toBeTruthy();
  });

  it("GivenAnEpicWithNoMilestone_WhenShown_ThenTheGroupSaysWhatItIs", async () => {
    await seeded("/p/ai/milestones");

    const section = await screen.findByRole("region", { name: "No milestone" });
    expect(within(section).getByText(/Their tickets still build by stage/)).toBeTruthy();
  });

  it("GivenAllProjects_WhenRoadmapOpens_ThenEachProjectHasItsHeading", async () => {
    await seeded("/all/milestones");

    expect(await screen.findByRole("region", { name: "Andy Intelligence" })).toBeTruthy();
    const ops = screen.getByRole("region", { name: "Ops" });
    expect(within(ops).getByText("No milestones yet")).toBeTruthy();
    expect(within(ops).getByRole("link", { name: "Open the Product page" })).toBeTruthy();
  });

  it("GivenAProjectIsOpen_WhenPlanShows_ThenItsSidebarLinkIsCurrent", async () => {
    await seeded("/p/ai/milestones");

    const nav = await screen.findByRole("navigation", { name: "Main" });
    const link = within(nav).getByRole("link", { name: "Plan" });
    expect(link.getAttribute("href")).toBe("/p/ai/milestones");
    expect(link.getAttribute("aria-current")).toBe("page");
  });
});

describe("roadmap milestone case (ADR-0149, AI-365)", () => {
  const CASE = {
    serves: "Andy, deciding what to build",
    expectedReturn: "He decides in a minute.",
    cheapestTest: "Ask him with one case.",
  };

  it("GivenANotReviewedMilestoneWithNoCase_WhenOpened_ThenItSaysSoAndAndyCanStillApprove", async () => {
    const { harness } = await seeded("/p/ai/milestones");

    await harness.user.click(await screen.findByRole("button", { name: /^M2: Self-hosting/ }));

    const kase = await screen.findByRole("region", { name: "Case for M2: Self-hosting" });
    expect(within(kase).getByText("No case written yet. You can still approve it.")).toBeTruthy();
    expect(within(kase).getByText("2 tickets: 2 unsized")).toBeTruthy();
    await harness.user.click(
      screen.getByRole("button", { name: "Status of M2: Self-hosting: Not reviewed" }),
    );
    await harness.user.click(await screen.findByRole("menuitemradio", { name: "Approved" }));
    await waitFor(async () =>
      expect((await harness.milestones.get("ai", "m2"))?.status).toBe("approved"),
    );
  });

  it("GivenANotReviewedMilestone_WhenTheOwnerWritesItsCase_ThenItIsShownSavedAndLogged", async () => {
    const { harness } = await seeded("/p/ai/milestones");
    await harness.user.click(await screen.findByRole("button", { name: /^M2: Self-hosting/ }));
    const kase = await screen.findByRole("region", { name: "Case for M2: Self-hosting" });

    await harness.user.click(within(kase).getByRole("button", { name: "Write case" }));
    await harness.user.type(within(kase).getByRole("textbox", { name: "Serves" }), CASE.serves);
    await harness.user.type(
      within(kase).getByRole("textbox", { name: "Expected return" }),
      CASE.expectedReturn,
    );
    await harness.user.type(
      within(kase).getByRole("textbox", { name: "Cheapest test" }),
      CASE.cheapestTest,
    );
    await harness.user.click(within(kase).getByRole("button", { name: "Save case" }));

    await waitFor(async () =>
      expect((await harness.milestones.get("ai", "m2"))?.case).toEqual(CASE),
    );
    expect(await within(kase).findByText(CASE.expectedReturn)).toBeTruthy();
    const log = await harness.configChanges.listForProject("ai");
    expect(log.find((c) => c.entity === "milestone" && "case" in c.diff)?.diff).toEqual({
      case: { from: null, to: CASE },
    });
  });

  it("GivenAnApprovedMilestoneWithoutACase_WhenOpened_ThenNoCaseBlockShows", async () => {
    const { harness } = await seeded("/p/ai/milestones");

    await harness.user.click(await screen.findByRole("button", { name: /^M1: First flow/ }));

    await screen.findByRole("button", { name: "Status of M1: First flow: Approved" });
    expect(screen.queryByRole("region", { name: "Case for M1: First flow" })).toBeNull();
  });
});

/** AI-403: every epic is listed under its milestone, since the board shows epics only as headers. */
describe("every epic on the roadmap", () => {
  const epicRow = (key: string) => document.querySelector<HTMLElement>(`li[data-epic="${key}"]`);

  it("GivenADoneEpic_WhenItsMilestoneOpens_ThenItIsListedWithStateProgressAndALinkToItsPanel", async () => {
    const { harness, done } = await seeded("/p/ai/milestones");

    await harness.user.click(await screen.findByRole("button", { name: /^M1: First flow/ }));

    const item = await waitFor(() => epicRow(done.key)!);
    expect(item.querySelector("[data-epic-state]")?.textContent).toBe("Done");
    expect(within(item).getByText("1 of 1 done")).toBeTruthy();
    await harness.user.click(within(item).getByRole("link", { name: new RegExp(done.key) }));
    await waitFor(() => expect(harness.router.state.location.pathname).toBe(`/p/ai/t/${done.key}`));
  });

  it("GivenAnEpicWithNoTickets_WhenItsMilestoneOpens_ThenItIsStillListedAsNotStarted", async () => {
    const { harness, mobile } = await seeded("/p/ai/milestones");

    await harness.user.click(await screen.findByRole("button", { name: /^M3: Mobile/ }));

    const item = await waitFor(() => epicRow(mobile.key)!);
    expect(within(item).getByText("Phone app")).toBeTruthy();
    expect(within(item).getByText("Not started")).toBeTruthy();
    expect(within(item).getByText("No tickets yet")).toBeTruthy();
  });

  it("GivenAnEpicWithNoMilestoneAndNoTickets_WhenTheRoadmapShows_ThenItIsInTheNoMilestoneGroup", async () => {
    const { loose } = await seeded("/p/ai/milestones");

    const section = await screen.findByRole("region", { name: "No milestone" });
    const item = within(section)
      .getByRole("link", { name: new RegExp(loose.key) })
      .closest("li")!;
    expect(within(item).getByText("Not started")).toBeTruthy();
  });

  it("GivenAChildEpic_WhenItsParentsMilestoneOpens_ThenItIsListedUnderItsParentWithALink", async () => {
    let childKey = "";
    const { harness, hosting } = await seeded("/p/ai/milestones", async ({ tracker }, epics) => {
      const child = await tracker.createTicket(
        "ai",
        { title: "Runner pool", type: "epic", parentId: epics.hosting.id },
        "andy",
      );
      childKey = child.key;
    });

    await harness.user.click(await screen.findByRole("button", { name: /^M2: Self-hosting/ }));
    // AI-621: a child epic sits in its parent's branch of the Plan tree.
    await harness.user.click(await screen.findByRole("button", { name: `Expand ${hosting.key}` }));

    const item = await waitFor(() => epicRow(childKey)!);
    expect(item.getAttribute("data-parent-epic")).toBe(hosting.key);
    expect(item.parentElement!.closest("li[data-epic]")).toBe(epicRow(hosting.key));
    expect(within(item).getByText("Not started")).toBeTruthy();
    await harness.user.click(within(item).getByRole("link", { name: new RegExp(childKey) }));
    await waitFor(() => expect(harness.router.state.location.pathname).toBe(`/p/ai/t/${childKey}`));
  });
});

/** AI-456: what a milestone's and an epic's tickets have cost, from the stored totals. */
describe("roadmap cost (AI-456)", () => {
  const usage = {
    inputTokens: 1_200_000,
    outputTokens: 34_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turns: 1,
    wallMs: 1000,
  };

  it("GivenFinishedAgentTasksUnderAMilestone_WhenRoadmapOpens_ThenItsCostShows_AndItsEpicsOnExpand", async () => {
    const { hosting } = await seeded(
      "/p/ai/milestones",
      async ({ tracker, costedRuns: runs }, epics) => {
        const child = (await tracker.listTickets("ai")).find(
          (t) => t.parentId === epics.hosting.id,
        )!;
        const ended = async (provider: "claude-sub" | "claude-api", costUsd: number) => {
          const run = await runs.create({
            projectId: "ai",
            ticketId: child.id,
            step: "build",
            route: { harness: "claude-code", provider, model: "sonnet" },
            tier: null,
          });
          await runs.update(
            run.id,
            { status: "succeeded", endedAt: "2026-12-01T10:00:00.000Z", costUsd, usage },
            ["queued"],
          );
        };
        await ended("claude-sub", 1.5);
        await ended("claude-api", 0.42);
      },
    );

    const full =
      "Cost so far: $0.42 paid, ~$1.50 subscription use at API prices · 2.4M tokens in, 68K out";
    const chip = await waitFor(() => {
      const el = row(/^M2: Self-hosting/).querySelector("[data-cost]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(chip.textContent).toBe("$0.42 paid + ~$1.50 so far");
    expect(chip.getAttribute("title")).toBe(full);
    // A milestone with no finished agent task shows no cost.
    expect(row(/^M3: Mobile/).querySelector("[data-cost]")).toBeNull();

    // Open, a not-reviewed milestone shows the full line with its case, and each epic its own.
    fireEvent.click(row(/^M2: Self-hosting/));
    expect((await screen.findByLabelText("Cost of M2: Self-hosting")).textContent).toBe(full);
    const epicRow = document.querySelector(`li[data-epic="${hosting.key}"]`)!;
    expect(epicRow.querySelector("[data-cost]")?.textContent).toBe("$0.42 paid + ~$1.50 so far");
  });
});
