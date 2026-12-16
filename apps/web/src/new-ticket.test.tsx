import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { InMemoryChatModel } from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { nextMilestoneName } from "@/components/NewPlanSteps";
import { startOptions } from "@/components/NewTicketSteps";
import { Toaster, resetToasts } from "@/components/ui/toast";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";

/**
 * AI-632: the New ticket wizard from any screen, over the real API in-process: Describe (same
 * call as MCP create_ticket), Refine (the refine chat on the Ideas ticket), Start. AI-682: the
 * same dialog's milestone (into its interview) and epic (into its breakdown). AI-916: one
 * description first, sorted into the kind (MCP sort_new_work), with a switch to override.
 */

const REPO = "albernhagen/andy-intelligence";
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const proposal = {
  summary: "A filter box on the board.",
  type: "feature",
  size: "S",
  sizeReason: "One input on one screen.",
  risk: "low",
  riskReason: "UI only.",
  confidence: "high",
  confidenceReason: "Clear ask.",
  outOfScope: ["Saved filters"],
  touches: ["apps/web/src/pages/BoardPage.tsx"],
  body: "Andy can't find a card on a long board. Add a filter box.",
  acceptanceCriteria: ["WHEN Andy types in the filter the system shall show matching cards"],
  gaps: [],
};

// Radix RadioGroup (Start's options) measures itself.
stubResizeObserver();
afterEach(() => act(() => resetToasts()));

async function board(opts: Parameters<typeof renderApp>[1] = {}) {
  const harness = renderApp("/p/ai", { githubConnected: true, ...opts });
  render(<Toaster />);
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  harness.codeHost.files.set(BRIEF_PATH, "# Project brief");
  const epic = await harness.service.create(
    "ai",
    { type: "epic", title: "UX overhaul", outcome: "Calls to action are easy to see" },
    "andy",
  );
  await harness.router.invalidate();
  await screen.findByRole("heading", { name: /Board/ }, PAGE_LOAD);
  return { harness, epic };
}

/** New, describe, Continue: with no chat here the sort falls back to a ticket titled by it. */
async function describeTicket(harness: ReturnType<typeof renderApp>, title: string) {
  await harness.user.click(screen.getByRole("button", { name: /^New\b/ }));
  const describe = await screen.findByRole("form", { name: "Describe the work" });
  await harness.user.type(within(describe).getByLabelText("What do you want done?"), title);
  await harness.user.click(within(describe).getByRole("button", { name: "Continue" }));
  const form = await screen.findByRole("form", { name: "New ticket" });
  expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe(title);
  return form;
}

const created = async (harness: ReturnType<typeof renderApp>) =>
  (await harness.tracker.listTickets("ai")).find((t) => t.key === "AI-2");

describe("New ticket wizard", () => {
  it("GivenATitleAndEpic_WhenAndySavesToIdeas_ThenItLandsInIdeasUnderItAndAToastNamesIt", async () => {
    const { harness, epic } = await board();
    const form = await describeTicket(harness, "Add a quick filter");
    await harness.user.selectOptions(
      await within(form).findByLabelText("Epic (optional)"),
      epic.id,
    );

    await harness.user.click(within(form).getByRole("button", { name: "Save to Ideas" }));

    expect(await screen.findByText(/^Created AI-2: Add a quick filter$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New ticket" })).toBeNull();
    expect(await created(harness)).toMatchObject({
      parentId: epic.id,
      stage: "backlog",
      upNextRank: null,
    });
  });

  it("GivenChatOn_WhenAndyRefinesWithClaudeAndApplies_ThenStartOffersKeepReadyAndFinishCloses", async () => {
    const model = new InMemoryChatModel({ chunks: ["Clear."], usage, toolInput: proposal });
    const { harness } = await board({ chatModel: model });
    const form = await describeTicket(harness, "Add a quick filter");
    await harness.user.click(within(form).getByRole("button", { name: "Next: refine" }));

    const chat = await screen.findByRole("form", { name: "Refine chat" }, PAGE_LOAD);
    await harness.user.click(within(chat).getByRole("button", { name: "Refine with Claude" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    await harness.user.click(screen.getByRole("button", { name: "Apply to the ticket" }));
    expect(await screen.findByText(/AI-2 meets its Ready checklist and is Ready/)).toBeTruthy();

    await harness.user.click(screen.getByRole("button", { name: "Next: start" }));
    const keep = await screen.findByRole("radio", { name: /Keep Ready/ });
    expect(keep.getAttribute("aria-checked")).toBe("true");
    // Builds are off for a new project: Start build now says so and can't be picked.
    expect(screen.getByRole("radio", { name: /Start build now/ }).hasAttribute("disabled")).toBe(
      true,
    );
    await harness.user.click(screen.getByRole("button", { name: "Finish" }));

    expect(await screen.findByText(/^Created AI-2: Add a quick filter$/)).toBeTruthy();
    expect(await created(harness)).toMatchObject({ stage: "ready", size: "S", type: "feature" });
  });

  it("GivenRefineSkipped_WhenAndyFinishes_ThenTheDefaultSendsItToUpNextForAutoRefine", async () => {
    const { harness } = await board();
    const form = await describeTicket(harness, "Fix flaky check");
    await harness.user.click(within(form).getByRole("button", { name: "Next: refine" }));
    await harness.user.click(await screen.findByRole("button", { name: "Skip to start" }));

    const upNext = await screen.findByRole("radio", { name: /Up next/ });
    expect(upNext.getAttribute("aria-checked")).toBe("true");
    expect(upNext.textContent).toMatch(/Auto-refine readies it/);
    await harness.user.click(screen.getByRole("button", { name: "Finish" }));

    await screen.findByText(/^Created AI-2: Fix flaky check$/);
    expect(screen.getByText("In Up next.")).toBeTruthy();
    expect((await created(harness))?.upNextRank).not.toBeNull();
  });

  it("GivenAnyScreen_WhenAndyPressesC_ThenNewOpensOnOneDescriptionBoxFocused", async () => {
    const { harness } = await board();

    await harness.user.keyboard("c");

    const form = await screen.findByRole("form", { name: "Describe the work" });
    expect(screen.getByRole("heading", { name: "New" })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(within(form).getByLabelText("What do you want done?")),
    );
  });

  it("GivenTheSortCallFailsOnTheNetwork_WhenAndyContinues_ThenItGoesOnAsATicketWithHisText", async () => {
    const { harness } = await board({
      beforeFetch: async (request) => {
        if (request.url.endsWith("/new/sort")) throw new Error("offline");
      },
    });
    await describeTicket(harness, "Keep my words");

    expect(screen.getByLabelText("Why this kind").textContent).toMatch(/couldn't sort it/);
  });

  it("GivenTheSortIsRefused_WhenAndyContinues_ThenStep1StaysWithTheError", async () => {
    const { harness } = await board();
    await harness.user.keyboard("c");
    const describe = await screen.findByRole("form", { name: "Describe the work" });
    await harness.user.click(within(describe).getByLabelText("What do you want done?"));
    await harness.user.paste("x".repeat(8_001));

    await harness.user.click(within(describe).getByRole("button", { name: "Continue" }));

    expect(await within(describe).findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New ticket" })).toBeNull();
  });

  it("GivenChatIsOff_WhenAndyContinues_ThenItStartsAsATicketAndSaysWhy", async () => {
    const { harness } = await board();
    await describeTicket(harness, "Fix the export button");

    expect(screen.getByLabelText("Why this kind").textContent).toMatch(/^Started as a ticket: /);
    expect(screen.getByRole("heading", { name: "New ticket" })).toBeTruthy();
  });

  it("GivenTheCreateFails_WhenAndySubmits_ThenTheWizardStaysWithTheErrorAndHisText", async () => {
    let fail = false;
    const { harness } = await board({
      beforeFetch: async (request) => {
        if (fail && request.method === "POST" && request.url.endsWith("/tickets"))
          throw new Error("offline");
      },
    });
    const form = await describeTicket(harness, "Keep me");
    fail = true;

    await harness.user.click(within(form).getByRole("button", { name: "Save to Ideas" }));

    expect(await within(form).findByRole("alert")).toBeTruthy();
    expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe("Keep me");
    expect((await harness.tracker.listTickets("ai")).some((t) => t.title === "Keep me")).toBe(
      false,
    );
  });
});

const AT = "2026-12-08T00:00:00.000Z";

describe("New milestone and epic", () => {
  it("GivenApproveNow_WhenAndyCreatesAMilestone_ThenItIsApprovedAndItsInterviewOpensInPlace", async () => {
    const { harness } = await board();

    await harness.user.keyboard("m");
    const form = await screen.findByRole("form", { name: "New milestone" });
    const name = within(form).getByLabelText<HTMLInputElement>("Name");
    await waitFor(() => expect(name.value).toBe("M1: "));
    await harness.user.type(name, "Plan from the web");
    await harness.user.type(within(form).getByLabelText("Outcome"), "Andy plans in the web UI.");
    await harness.user.click(within(form).getByRole("button", { name: "Next: interview" }));

    // Chat is off in this harness: the interview says so, in place.
    expect(await screen.findByText(/Chat with Claude is off for this project/)).toBeTruthy();
    const [m] = await harness.milestones.list("ai");
    expect(m).toMatchObject({
      name: "M1: Plan from the web",
      outcome: "Andy plans in the web UI.",
      status: "approved",
    });
    await harness.user.click(screen.getByRole("button", { name: "Done" }));
    expect(await screen.findByText("Created milestone M1: Plan from the web")).toBeTruthy();
  });

  it("GivenApproveNowOff_WhenAndyCreates_ThenItWaitsNotReviewedAndTheDialogCloses", async () => {
    const { harness } = await board();
    await harness.user.keyboard("m");
    const form = await screen.findByRole("form", { name: "New milestone" });
    await harness.user.type(within(form).getByLabelText("Outcome"), "Something works.");
    await harness.user.click(within(form).getByRole("checkbox", { name: /Approve it now/ }));

    await harness.user.click(within(form).getByRole("button", { name: "Create" }));

    expect(await screen.findByText(/^Created milestone M1:/)).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New milestone" })).toBeNull();
    expect((await harness.milestones.list("ai"))[0]?.status).toBe("not_reviewed");
  });

  it("GivenAnApprovedMilestone_WhenAndyCreatesAnEpic_ThenItIsInThatMilestoneWithItsBreakdownInPlace", async () => {
    const { harness } = await board();
    await harness.milestones.create({
      id: "m1",
      projectId: "ai",
      name: "M1: First flow",
      outcome: "It works",
      order: 0,
      status: "approved",
      createdAt: AT,
      updatedAt: AT,
    });

    await harness.user.keyboard("e");
    const form = await screen.findByRole("form", { name: "New epic" });
    await waitFor(() =>
      expect(within(form).getByLabelText<HTMLSelectElement>("Milestone").value).toBe("m1"),
    );
    await harness.user.type(within(form).getByLabelText("Title"), "Plan from the web");
    await harness.user.type(
      within(form).getByLabelText("Outcome (optional)"),
      "Andy plans in the web UI",
    );
    await harness.user.click(within(form).getByRole("button", { name: "Next: breakdown" }));

    expect(await screen.findByRole("heading", { name: "New epic · AI-2" })).toBeTruthy();
    expect(await created(harness)).toMatchObject({
      type: "epic",
      milestoneId: "m1",
      outcome: "Andy plans in the web UI",
    });
  });

  it("GivenTheKindSwitch_WhenAndyPicksMilestone_ThenTheMilestoneFormShowsWithTheDraftedName", async () => {
    const { harness } = await board();
    await describeTicket(harness, "Plan from the web");

    await harness.user.click(screen.getByRole("button", { name: "Milestone" }));

    const form = await screen.findByRole("form", { name: "New milestone" });
    await waitFor(() =>
      expect(within(form).getByLabelText<HTMLInputElement>("Name").value).toBe(
        "M1: Plan from the web",
      ),
    );
  });

  it("GivenClaudeSortsAnEpic_WhenAndyContinues_ThenTheEpicFormIsPrefilledWithWhy", async () => {
    const model = new InMemoryChatModel({
      chunks: [],
      usage,
      toolInput: {
        kind: "epic",
        title: "Plan from the web",
        body: "",
        outcome: "Andy plans in the web UI.",
        reason: "Several screens toward one outcome.",
      },
    });
    const { harness } = await board({ chatModel: model });
    await harness.user.keyboard("c");
    const describe = await screen.findByRole("form", { name: "Describe the work" });
    await harness.user.type(
      within(describe).getByLabelText("What do you want done?"),
      "Let me plan milestones and epics from the web",
    );
    await harness.user.click(within(describe).getByRole("button", { name: "Continue" }));

    const form = await screen.findByRole("form", { name: "New epic" }, PAGE_LOAD);
    expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe("Plan from the web");
    expect(within(form).getByLabelText<HTMLInputElement>("Outcome (optional)").value).toBe(
      "Andy plans in the web UI.",
    );
    expect(screen.getByLabelText("Why this kind").textContent).toBe(
      "Claude sorted this as an epic: Several screens toward one outcome.",
    );
    expect(await harness.tracker.listTickets("ai")).toHaveLength(1);
  });
});

describe("New milestone and epic: partial failures", () => {
  const approvedM1 = (harness: ReturnType<typeof renderApp>) =>
    harness.milestones.create({
      id: "m1",
      projectId: "ai",
      name: "M1: First flow",
      outcome: "It works",
      order: 0,
      status: "approved",
      createdAt: AT,
      updatedAt: AT,
    });

  it("GivenTheApproveIsRefused_WhenAndyCreates_ThenTheMilestoneExistsNotReviewedTheErrorSaysSoAndTheFieldsClear", async () => {
    const { harness } = await board({
      beforeFetch: async (request) => {
        if (request.method === "PATCH" && /\/milestones\//.test(request.url))
          throw new Error("offline");
      },
    });
    await harness.user.keyboard("m");
    const form = await screen.findByRole("form", { name: "New milestone" });
    await harness.user.type(within(form).getByLabelText("Outcome"), "Something works.");

    await harness.user.click(within(form).getByRole("button", { name: "Next: interview" }));

    expect(await within(form).findByText(/was created but is still Not reviewed/)).toBeTruthy();
    expect(within(form).getByLabelText<HTMLInputElement>("Outcome").value).toBe("");
    const all = await harness.milestones.list("ai");
    expect(all).toHaveLength(1);
    expect(all[0]?.status).toBe("not_reviewed");
  });

  it("GivenTheAttachIsRefused_WhenAndyCreatesAnEpic_ThenItExistsWithNoMilestoneAndTheTitleClears", async () => {
    const { harness } = await board({
      beforeFetch: async (request) => {
        if (request.method === "PUT" && request.url.endsWith("/milestone"))
          throw new Error("offline");
      },
    });
    await approvedM1(harness);
    await harness.user.keyboard("e");
    const form = await screen.findByRole("form", { name: "New epic" });
    await waitFor(() =>
      expect(within(form).getByLabelText<HTMLSelectElement>("Milestone").value).toBe("m1"),
    );
    await harness.user.type(within(form).getByLabelText("Title"), "Plan from the web");

    await harness.user.click(within(form).getByRole("button", { name: "Next: breakdown" }));

    expect(await within(form).findByText(/AI-2 was created with no milestone/)).toBeTruthy();
    expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe("");
    expect(await created(harness)).toMatchObject({ type: "epic", milestoneId: null });
  });

  it("GivenNoMilestone_WhenAndyCreatesAnEpic_ThenItIsCreatedWithNoneAndItsBreakdownSaysToPickOne", async () => {
    const { harness } = await board();
    await approvedM1(harness);
    await harness.user.keyboard("e");
    const form = await screen.findByRole("form", { name: "New epic" });
    await harness.user.type(within(form).getByLabelText("Title"), "Plan from the web");
    await harness.user.selectOptions(within(form).getByLabelText("Milestone"), "");

    await harness.user.click(within(form).getByRole("button", { name: "Next: breakdown" }));

    expect(await screen.findByText(/Pick a milestone for this epic first/)).toBeTruthy();
    expect(await created(harness)).toMatchObject({ type: "epic", milestoneId: null });
  });

  it("GivenTheTicketStepsAreOpen_WhenAndyPressesE_ThenTheDialogKeepsItsStep", async () => {
    const { harness } = await board();
    const form = await describeTicket(harness, "Keep going");
    await harness.user.click(within(form).getByRole("button", { name: "Next: refine" }));
    const skip = await screen.findByRole("button", { name: "Skip to start" });
    skip.focus();

    await harness.user.keyboard("e");

    expect(screen.queryByRole("form", { name: "New epic" })).toBeNull();
    expect(screen.getByRole("heading", { name: "New ticket · AI-2" })).toBeTruthy();
  });
});

describe("nextMilestoneName", () => {
  it("GivenNumberedMilestones_ThenItIsOnePastTheHighest", () => {
    expect(nextMilestoneName(["M1: A", "M4: B", "Later"])).toBe("M5: ");
  });

  it("GivenNoNumbers_ThenItCountsThem", () => {
    expect(nextMilestoneName([])).toBe("M1: ");
    expect(nextMilestoneName(["Beta"])).toBe("M2: ");
  });
});

describe("startOptions", () => {
  const project = { autoRefine: true, autoBuild: true, buildEnabled: true, mergeMode: null };

  it("GivenAReadyTicketWithAutoBuild_ThenKeepReadySaysAutoBuildStartsIt", () => {
    const { options, initial } = startOptions({ stage: "ready" }, project);
    expect(initial).toBe("ready");
    expect(options[0]!.description).toBe(
      "Then auto-build starts it in order, and you merge its PR.",
    );
    // Auto-build may already be starting it: no second start to race it.
    expect(options.map((o) => o.value)).toEqual(["ready"]);
  });

  it("GivenAReadyTicketWithAutoBuildOffAndBuildsOn_ThenStartBuildNowCanBePicked", () => {
    const { options } = startOptions({ stage: "ready" }, { ...project, autoBuild: false });
    expect(options.map((o) => o.value)).toEqual(["ready", "build"]);
    expect(options[1]!.disabled).toBe(false);
  });

  it("GivenAutoRefineOff_ThenUpNextSaysAndyRefinesIt", () => {
    const { options, initial } = startOptions(
      { stage: "backlog" },
      { ...project, autoRefine: false, mergeMode: "all-clean" },
    );
    expect(initial).toBe("up-next");
    expect(options[0]!.description).toMatch(/You refine it on its page/);
  });
});
