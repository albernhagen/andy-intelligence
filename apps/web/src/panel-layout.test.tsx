import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import type { Workflow } from "@andy/contracts";
import { nextMove } from "@/components/MoveControls";
import { withoutSelfLink } from "@/components/TicketWorkflow";
import { readyStory, renderApp } from "@/test/harness";
import { optionsOf, pick } from "@/test/pick";

/**
 * AI-336: the ticket panel leads with the decision (the next move, open questions, the PR);
 * the rail is Details, then How it runs (collapsed, naming its values); an epic leads with its
 * outcome, tickets and milestone.
 */

const AT = "2026-11-21T00:00:00.000Z";
const REPOS = ["albernhagen/andy-intelligence"];

async function seeded(fields: Record<string, unknown> = readyStory, repos?: string[]) {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI", ...(repos ? { repos } : {}) });
  const ticket = await harness.service.create("ai", { title: "Board", ...fields }, "andy");
  const open = async (key = ticket.key) => {
    await harness.router.navigate({ to: `/p/ai/t/${key}` });
    return screen.findByRole("dialog", { name: new RegExp(`^${key}: `) });
  };
  return { ...harness, ticket, open };
}

/** Filled buttons and button links: the primary variant's class (design.md: one per screen). */
const primaries = (root: HTMLElement) => [
  ...root.querySelectorAll("button.bg-primary, a.bg-primary"),
];

/** True when `a` comes before `b` in the document. */
const before = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe("ticket panel layout", () => {
  it("GivenEachStage_WhenAskedForTheNextMove_ThenItIsTheOneStepForwardOrReopen", () => {
    expect(nextMove("backlog")).toBe("ready");
    expect(nextMove("ready")).toBe("in_progress");
    expect(nextMove("in_progress")).toBe("ready_for_review");
    expect(nextMove("ready_for_review")).toBe("done");
    expect(nextMove("done")).toBeNull();
    expect(nextMove("cancelled")).toBe("backlog");
  });

  it("GivenATicketInIdeas_WhenThePanelOpens_ThenMoveItToUpNextIsTheOnlyPrimaryAndItWorks", async () => {
    const { open, user } = await seeded();
    const panel = await open();
    const strip = await within(panel).findByRole("region", { name: "Workflow" });

    // AI-909: the strip's button is the one filled button, and it takes the step in place.
    const move = within(strip).getByRole("button", { name: "Move it to Up next" });
    expect(primaries(panel)).toEqual([move]);
    expect(within(panel).queryByRole("button", { name: "Move to Ready" })).toBeNull();
    expect(before(strip, within(panel).getByRole("heading", { name: "AI-1: Board" }))).toBe(true);

    await user.click(move);
    await within(panel).findByText("Up next · Ready checklist met");
    expect(within(panel).queryByRole("button", { name: "Move it to Up next" })).toBeNull();
  });

  it("GivenAutoRefineOff_WhenAndyClicksRefineItOnAnUpNextTicket_ThenARefineTaskStarts", async () => {
    const { open, service, tracker, runs, ticket, user } = await seeded({ type: "feature" }, REPOS);
    await tracker.updateProject("ai", { autoRefine: false });
    await service.setUpNext("ai", ticket.id, { upNext: true }, "andy");
    const panel = await open();

    const strip = await within(panel).findByRole("region", { name: "Workflow" });
    await user.click(within(strip).getByRole("button", { name: "Refine it" }));

    await expect
      .poll(async () => (await runs.listForTicket("ai", ticket.id)).map((r) => r.step))
      .toEqual(["refine"]);
  });

  it("GivenAutoBuildOff_WhenAndyClicksStartTheBuildOnAReadyTicket_ThenABuildTaskStarts", async () => {
    const { open, service, tracker, runs, ticket, user } = await seeded(readyStory, REPOS);
    await tracker.updateProject("ai", { autoBuild: false, buildEnabled: true });
    await service.move("ai", ticket.id, "ready", "andy");
    const panel = await open();

    const strip = await within(panel).findByRole("region", { name: "Workflow" });
    await user.click(within(strip).getByRole("button", { name: "Start the build" }));

    await expect
      .poll(async () => (await runs.listForTicket("ai", ticket.id)).map((r) => r.step))
      .toEqual(["build"]);
  });

  it("GivenAnActionLinkingBackToItsOwnPage_WhenShown_ThenItIsDroppedUnlessItTakesAStep", () => {
    const here = "/p/ai/t/AI-1";
    const w = (action: Workflow["action"]): Workflow => ({
      steps: [],
      current: "refine",
      actor: "andy",
      headline: "h",
      action,
      next: null,
      running: null,
      questions: null,
    });
    expect(withoutSelfLink(w({ label: "Open it", href: here }), here).action).toBeNull();
    const step = { label: "Move it to Up next", href: here, do: "up_next" as const };
    expect(withoutSelfLink(w(step), here).action).toEqual(step);
    const elsewhere = { label: "Answer", href: `${here}#questions` };
    expect(withoutSelfLink(w(elsewhere), here).action).toEqual(elsewhere);
  });

  it("GivenATicketMissingTheReadyChecklist_WhenMoveIsOpened_ThenReadyIsNotOfferedAndTheGapsAreOneLine", async () => {
    const { open, user } = await seeded({});
    const panel = await open();
    await user.click(await within(panel).findByRole("button", { name: "Move…" }));

    expect(within(panel).queryByRole("button", { name: "Move to Ready" })).toBeNull();
    expect(within(panel).getByRole("button", { name: "Move to Up next" })).toBeTruthy();
    expect((await within(panel).findByLabelText("Ready checklist missing")).textContent).toMatch(
      /^Ready checklist still misses: /,
    );
  });

  it("GivenAReadyTicket_WhenMoveIsOpened_ThenOnlyForceMoveIsThereAsOutline", async () => {
    const { open, service, ticket, user } = await seeded();
    await service.move("ai", ticket.id, "ready", "andy");
    const panel = await open();

    await within(panel).findByRole("button", { name: "Move…" });
    expect(within(panel).queryByRole("button", { name: "Move to In progress" })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Move…" }));

    // AI-910: Working's steps are never plain moves; Force move stays for exceptions.
    expect(within(panel).queryByRole("button", { name: "Move to In progress" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Move to Backlog" })).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Force move…" }));
    expect(primaries(panel).length).toBeLessThanOrEqual(1);

    // Collapsing Move… closes the force form too; reopening starts without it.
    await user.click(within(panel).getByRole("button", { name: "Move…" }));
    expect(within(panel).queryByLabelText("Force to")).toBeNull();
    await user.click(within(panel).getByRole("button", { name: "Move…" }));
    expect(within(panel).queryByLabelText("Force to")).toBeNull();
    expect(within(panel).getByRole("button", { name: "Force move…" })).toBeTruthy();
  });

  it("GivenAForceFormOpen_WhenAndySwitchesTicket_ThenTheNextTicketStartsWithMoveCollapsed", async () => {
    const { open, service, user } = await seeded();
    await service.create("ai", { title: "Other" }, "andy");
    let panel = await open();
    await user.click(within(panel).getByRole("button", { name: "Move…" }));
    await user.click(within(panel).getByRole("button", { name: "Force move…" }));
    await pick(user, within(panel).getByRole("combobox", { name: "Force to" }), "Done");

    panel = await open("AI-2");

    expect(within(panel).getByRole("button", { name: "Move…" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    expect(within(panel).queryByLabelText("Force to")).toBeNull();
  });

  it("GivenAnOpenQuestion_WhenThePanelOpens_ThenItShowsInNextAboveTheTitle", async () => {
    const { open, service, ticket } = await seeded();
    await service.ask("ai", ticket.id, { text: "Which lane?" }, "agent");
    const panel = await open();

    const next = await within(panel).findByRole("region", { name: "Next" });
    expect(await within(next).findByText("Which lane?")).toBeTruthy();
    expect(within(panel).getByRole("region", { name: "Questions" }).textContent).not.toContain(
      "Which lane?",
    );
    expect(primaries(panel)).toHaveLength(1);
  });

  it("GivenATicket_WhenThePanelOpens_ThenHowItRunsIsCollapsedAndNamesWorkerAndTier", async () => {
    const { open } = await seeded();
    const panel = await open();

    const group = await within(panel).findByRole("group", { name: "How it runs" });
    expect((group as HTMLDetailsElement).open).toBe(false);
    const summary = group.querySelector("summary")!;
    await within(summary).findByText(/Agent · \w+ tier/);
    // Every control the rail had stays inside it.
    expect(within(group).getByRole("radiogroup", { name: "Worker" })).toBeTruthy();
    expect(within(group).getByRole("region", { name: "Overrides" })).toBeTruthy();
    expect(await within(group).findByRole("region", { name: "Routing" })).toBeTruthy();
  });

  it("GivenATicket_WhenThePanelOpens_ThenDetailsHoldsTheFactsAndCancelSitsLast", async () => {
    const { open } = await seeded();
    const panel = await open();

    const rail = await within(panel).findByRole("complementary", { name: "Details" });
    for (const label of ["Type", "Size", "Epic"]) expect(within(rail).getByLabelText(label));
    expect(within(rail).getByRole("region", { name: "Blocked by" })).toBeTruthy();
    const sections = rail.querySelectorAll(":scope > *");
    expect(sections[sections.length - 1]!.getAttribute("aria-label")).toBe("Cancel and archive");
  });

  it("GivenAnEpicInAMilestone_WhenThePanelOpens_ThenOutcomeTicketsAndMilestoneComeBeforeTheDescription", async () => {
    const {
      milestones,
      tracker,
      service,
      open,
      ticket: epic,
    } = await seeded({ type: "epic", title: "Releases" });
    await milestones.create({
      id: "m6",
      projectId: "ai",
      name: "M6: Releases",
      outcome: "Releases work",
      order: 6,
      status: "approved",
      createdAt: AT,
      updatedAt: AT,
    });
    await tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m6" } }, "andy");
    await service.create("ai", { title: "Promote", parentId: epic.id }, "andy");
    const panel = await open();

    const outcome = await within(panel).findByRole("region", { name: "Outcome" });
    const tickets = await within(panel).findByRole("region", { name: "Tickets" });
    const milestone = await within(panel).findByRole("region", { name: "Milestone" });
    const description = within(panel).getByRole("heading", { name: "Description" });
    expect(before(outcome, tickets)).toBe(true);
    expect(before(tickets, milestone)).toBe(true);
    expect(before(milestone, description)).toBe(true);
    const rail = within(panel).getByRole("complementary", { name: "Details" });
    expect(within(rail).queryByRole("region", { name: "Milestone" })).toBeNull();
  });
});

/** AI-330: empty list fields fold into one Add row; a field with items shows as before. */
describe("list fields", () => {
  const LISTS = ["Acceptance criteria", "Assumptions", "Out of scope", "Touches"];

  it("GivenATicketWithNoListItems_WhenThePanelOpens_ThenNoListHeadingsShowAndOneAddRowOffersEach", async () => {
    const { open, user } = await seeded({ type: "feature", title: "Bare" });
    const panel = await open();

    const add = await within(panel).findByRole("combobox", { name: "Add a list" });
    const names = await optionsOf(user, add);
    for (const name of LISTS) {
      expect(within(panel).queryByRole("heading", { name })).toBeNull();
      expect(names).toContain(name);
    }
  });

  it("GivenOneListHasItems_WhenThePanelOpens_ThenItShowsAsTodayAndOnlyTheOthersFold", async () => {
    const { open, user } = await seeded({
      type: "feature",
      title: "Some",
      touches: ["apps/web/**"],
    });
    const panel = await open();

    const touches = await within(panel).findByRole("region", { name: "Touches" });
    expect(within(touches).getByText("apps/web/**")).toBeTruthy();
    const names = await optionsOf(
      user,
      within(panel).getByRole("combobox", { name: "Add a list" }),
    );
    expect(names).not.toContain("Touches");
    expect(names).toContain("Out of scope");
  });

  it("GivenTheAddRow_WhenAndyPicksAListByKeyboardAndAddsAnItem_ThenTheFieldShowsFocusedAndSaves", async () => {
    const { open, tracker, ticket, user } = await seeded({ type: "feature", title: "Bare" });
    const panel = await open();

    // Keyboard alone (Radix Select): focus, Enter opens on the first list, arrows, Enter picks.
    const add = await within(panel).findByRole("combobox", { name: "Add a list" });
    add.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("listbox");
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
    const input = await within(panel).findByLabelText("Add to out of scope");
    expect(document.activeElement).toBe(input);
    await user.type(input, "billing{Enter}");

    const field = within(panel).getByRole("region", { name: "Out of scope" });
    expect(await within(field).findByText("billing")).toBeTruthy();
    expect(
      within(within(panel).getByLabelText("Add a list")).queryByRole("option", {
        name: "Out of scope",
      }),
    ).toBeNull();
    expect((await tracker.getTicket("ai", ticket.id))?.outOfScope).toEqual(["billing"]);
  });

  it("GivenAllListsHaveItems_WhenThePanelOpens_ThenThereIsNoAddRow", async () => {
    const { open } = await seeded({
      type: "feature",
      title: "Full",
      acceptanceCriteria: ["a"],
      assumptions: ["b"],
      outOfScope: ["c"],
      touches: ["d"],
    });
    const panel = await open();

    await within(panel).findByRole("region", { name: "Touches" });
    expect(within(panel).queryByLabelText("Add a list")).toBeNull();
  });

  it("GivenAShownList_WhenItsLastItemIsRemoved_ThenTheFieldStaysUntilTheTicketCloses", async () => {
    const { open, user } = await seeded({ type: "feature", title: "One", touches: ["x"] });
    const panel = await open();

    await user.click(await within(panel).findByRole("button", { name: "Remove: x" }));

    await within(panel).findByLabelText("Add to touches");
    expect(within(panel).getByRole("region", { name: "Touches" })).toBeTruthy();
  });
});
