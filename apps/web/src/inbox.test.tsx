import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ConfigChange, type NewQuestion } from "@andy/contracts";
import { resetToasts, Toaster } from "@/components/ui/toast";
import { PAGE_LOAD, readyStory, renderApp } from "@/test/harness";
import { emulateWidth } from "@/test/phone";

/**
 * AI-30: Inbox v2: questions grouped by ticket, one-click suggested answers. AI-371: a list of
 * tickets beside the picked one's decisions; one decision at a time on a phone.
 */

type Harness = ReturnType<typeof renderApp>;

/**
 * Asks questions the way a refine run does (id `<runId>-q<n>`, not a UUID) and flags the ticket,
 * as `RunService` does after writing them.
 */
async function askAsRun(h: Harness, ticketId: string, runId: string, questions: NewQuestion[]) {
  const asked = await h.tracker.askQuestions("ai", ticketId, questions, `agent:${runId}`, runId);
  await h.tracker.updateTicket(
    "ai",
    ticketId,
    {
      fields: {
        needsAttention: true,
        dorStatus: "not_met",
        needsYouReason: {
          kind: "system",
          cause: "questions",
          note: "Test flag.",
          at: "2026-01-01T00:00:00.000Z",
        },
      },
    },
    "system",
  );
  return asked;
}

const layout: NewQuestion = {
  text: "Which layout?",
  options: ["Columns", "List"],
  suggestedAnswer: "List",
  assumptions: ["Desktop first"],
};
const colour: NewQuestion = { text: "Which colour?", options: [], suggestedAnswer: "Blue" };
const noSuggestion: NewQuestion = { text: "Who signs off?", options: ["Andy", "Nobody"] };

/** Opens `path` once seeding is done, refetching anything loaded while it ran. */
async function open(h: Harness, path: string) {
  await h.queryClient.invalidateQueries();
  await h.router.navigate({ href: path });
}

/** AI-1 (ready apart from its questions) has two questions, AI-2 (no size yet) one. */
async function twoTickets(path = "/p/ai/inbox", more?: (h: Harness) => Promise<void>) {
  const h = renderApp("/all/board");
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  const board = await h.service.create("ai", readyStory, "andy", { upNext: true });
  const panel = await h.service.create("ai", { type: "feature", title: "Panel" }, "andy");
  // Created first, so it sorts first by age: the readiness rule must still put AI-1 on top.
  await askAsRun(h, panel.id, "run2", [noSuggestion]);
  await askAsRun(h, board.id, "run1", [layout, colour]);
  await more?.(h);
  await open(h, path);
  return { ...h, board, panel };
}

/** Picks the ticket's row in the list, then returns its detail. */
async function card(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("article", { name });
}
const question = (text: string) => screen.queryByRole("listitem", { name: `Question: ${text}` });
/** The list's rows, in order. */
const rows = () =>
  screen
    .queryAllByRole("button")
    .filter((b) => b.hasAttribute("data-nav-item"))
    .map((b) => b.getAttribute("aria-label"));

afterEach(() => {
  vi.unstubAllGlobals();
  resetToasts();
});

describe("inbox v2", () => {
  it("GivenQuestionsOnSeveralTickets_WhenTheInboxOpens_ThenARowPerTicketSitsBesideThePickedOnesQuestions", async () => {
    await twoTickets();
    // The first row is picked: its questions show beside the list, no other ticket's.
    const board = await screen.findByRole("article", { name: "AI-1: Board" });
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "AI-1: Board" }).getAttribute("aria-current")).toBe(
      "true",
    );
    expect(screen.getByText("2 questions · 2 with a suggestion")).toBeTruthy();
    expect(screen.getAllByText("Who signs off?")).toHaveLength(1);
    expect(within(board).getAllByRole("listitem", { name: /^Question:/ })).toHaveLength(2);
    expect(within(board).getByRole("listitem", { name: "Question: Which layout?" })).toBeTruthy();
    expect(within(board).getByText("Feature")).toBeTruthy();
    expect(within(board).getByText("Backlog")).toBeTruthy();
    expect(within(board).getByRole("link", { name: "AI-1" }).getAttribute("href")).toBe(
      "/p/ai/t/AI-1",
    );
    expect(within(board).queryByRole("link", { name: "Open ticket" })).toBeNull();

    const panel = await card("AI-2: Panel");
    expect(within(panel).getByRole("listitem", { name: "Question: Who signs off?" })).toBeTruthy();
    expect(question("Which layout?")).toBeNull();
  });

  // AI-721: with Autopilot on (the default), the picked item says why it is Andy's; off, nothing.
  it("GivenAutopilotOn_WhenATicketWithQuestionsIsPicked_ThenItsDetailSaysWhyYou", async () => {
    await twoTickets();
    await card("AI-1: Board");
    // AI-1364: an unscored ticket no longer holds its answers; its questions have no cost rating,
    // so the line names that.
    const why = await screen.findByText(/It was asked before refine's cost of a wrong guess/);
    expect(why.closest("[data-why-you]")?.getAttribute("data-why-you")).toBe("no_cost_rating");
  });

  it("GivenAutopilotOff_WhenATicketIsPicked_ThenNoWhyYouLine", async () => {
    await twoTickets("/p/ai/inbox", async (h) => {
      await h.tracker.updateProject("ai", { autopilot: false });
    });
    await card("AI-1: Board");
    expect(screen.queryByText("Why you:")).toBeNull();
  });

  it("GivenATicketWhoseOnlyGapIsQuestions_WhenTheInboxOpens_ThenItsRowComesFirst", async () => {
    await twoTickets();
    await screen.findByRole("article", { name: "AI-1: Board" });
    expect(rows()).toEqual(["AI-1: Board", "AI-2: Panel"]);
  });

  it("GivenAQuestion_WhenTheInboxShowsIt_ThenTheSuggestedAnswerComesFirstAndIsMarked", async () => {
    await twoTickets();
    const item = within(await card("AI-1: Board")).getByRole("listitem", {
      name: "Question: Which layout?",
    });
    const choices = within(within(item).getByRole("group", { name: "Answers" })).getAllByRole(
      "button",
    );
    // Each answer shows the key that picks it (AI-371).
    expect(choices.map((b) => b.textContent)).toEqual(["1ListRecommended", "2Columns"]);
    // AI-1248: a recommended answer is not a pick, so it never gets the selected style.
    expect(choices[0]!.className).not.toMatch(/bg-selected|border-selected/);
    expect(within(item).getByRole("list", { name: "Assumptions" }).textContent).toBe(
      "Desktop first",
    );
    expect(within(item).getByLabelText("Your answer")).toBeTruthy();
  });

  it("GivenSeveralQuestions_WhenTheInboxOpens_ThenNoAnswerButtonIsAFilledPrimary", async () => {
    await twoTickets();
    await card("AI-1: Board");
    const answers = screen.getAllByRole("button", { name: "Answer" });
    expect(answers).toHaveLength(2);
    for (const b of answers) expect(b.className).not.toContain("bg-primary");
    // The one primary action on the screen (design.md).
    const primary = screen.getAllByRole("button").filter((b) => b.className.includes("bg-primary"));
    expect(primary.map((b) => b.textContent)).toEqual(["Take recommended (2)"]);
    const field = screen.getAllByLabelText("Your answer")[0]!;
    expect(field.getAttribute("name")).toBe("answer");
    expect(field.getAttribute("autocomplete")).toBe("off");
  });

  it("GivenAnUrgentQuestion_WhenTheInboxShowsIt_ThenTheUrgentMarkComesBeforeTheQuestion", async () => {
    await twoTickets("/p/ai/inbox", async (h) => {
      const ticket = await h.service.create("ai", { type: "chore", title: "Keys" }, "andy");
      await askAsRun(h, ticket.id, "run3", [
        { text: "Rotate now?", options: ["Yes", "No"], urgency: "high" },
      ]);
    });
    await card("AI-3: Keys");
    const item = await waitFor(() => {
      const q = question("Rotate now?");
      if (!q) throw new Error("not shown yet");
      return q;
    });
    const line = within(item).getByText("Rotate now?").parentElement!.parentElement!;
    expect(line.textContent).toBe("UrgentRotate now?");
  });

  it("GivenARunsQuestion_WhenAndyClicksAnOption_ThenItIsTheAnswerAndTheQuestionLeavesTheInbox", async () => {
    const h = await twoTickets();
    await card("AI-1: Board");
    // Two tickets, three questions: the header counts tickets (AI-347).
    expect(await screen.findByRole("link", { name: "Inbox 2 waiting on you" })).toBeTruthy();

    await h.user.click(
      within(question("Which layout?") as HTMLElement).getByRole("button", { name: "Columns" }),
    );

    await waitFor(() => expect(question("Which layout?")).toBeNull());
    // AI-1 still has a question open, so it still counts.
    expect(screen.getByRole("link", { name: "Inbox 2 waiting on you" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Needs you 2");
    const [answered] = await h.tracker.listQuestions({ ticketId: h.board.id, status: "answered" });
    expect(answered).toMatchObject({ id: "run1-q1", answer: "Columns", answeredVia: "ui" });
  });

  // AI-539: the inbox said "Needs you 1" beside five config proposals, each with its own action.
  it("GivenPendingConfigProposals_WhenTheInboxOpens_ThenTheHeadingAndSideNavCountEachOne", async () => {
    await twoTickets("/p/ai/inbox", async (h) => {
      for (const n of [1, 2, 3])
        await h.configChanges.createPending(
          ConfigChange.parse({
            id: crypto.randomUUID(),
            entity: "agents-md",
            entityId: "AGENTS.md",
            diff: { file: "AGENTS.md", text: `Rule ${n}` },
            actor: "agent",
            reason: "Seen on 3 PRs",
            status: "pending",
            createdAt: "2026-12-05T00:00:00.000Z",
            appliedAt: null,
            projectId: "ai",
            dedupeKey: `finding:${n}`,
          }),
          10,
        );
    });
    // Two tickets and three proposals.
    expect(await screen.findByRole("link", { name: "Inbox 5 waiting on you" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Needs you 5");
  });

  it("GivenFreeText_WhenAndySubmitsIt_ThenItIsTheAnswer", async () => {
    const h = await twoTickets();
    const item = within(await card("AI-2: Panel")).getByRole("listitem");
    await h.user.type(within(item).getByLabelText("Your answer"), "Ops lead");
    await h.user.click(within(item).getByRole("button", { name: "Answer" }));

    await waitFor(() => expect(question("Who signs off?")).toBeNull());
    const [answered] = await h.tracker.listQuestions({ ticketId: h.panel.id });
    expect(answered).toMatchObject({ status: "answered", answer: "Ops lead" });
  });

  it("GivenACardWithSuggestions_WhenAndyAcceptsAll_ThenEverySuggestedQuestionIsAnswered", async () => {
    const h = await twoTickets();
    await h.user.click(
      within(await card("AI-1: Board")).getByRole("button", { name: "Take recommended (2)" }),
    );

    // AI-1's last question answered: it leaves the inbox and, ready now, moves to Ready.
    await waitFor(() => expect(screen.queryByRole("article", { name: "AI-1: Board" })).toBeNull());
    const answers = await h.tracker.listQuestions({ ticketId: h.board.id });
    expect(answers.map((q) => [q.text, q.status, q.answer])).toEqual([
      ["Which layout?", "answered", "List"],
      ["Which colour?", "answered", "Blue"],
    ]);
    expect((await h.tracker.getTicket("ai", h.board.id))?.stage).toBe("ready");
    expect(screen.getByRole("link", { name: "Inbox 1 waiting on you" })).toBeTruthy();
    // A card with no suggestion offers no bulk action.
    expect(
      within(await card("AI-2: Panel")).queryByRole("button", { name: /Accept all/ }),
    ).toBeNull();
  });

  it("GivenOneAnswerFails_WhenAndyAcceptsAll_ThenItStopsAndShowsTheError", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await h.service.create("ai", readyStory, "andy");
    const [, second] = await askAsRun(h, t.id, "run1", [
      { text: "First?", suggestedAnswer: "A" },
      { text: "Second?", suggestedAnswer: "B" },
      { text: "Third?", suggestedAnswer: "C" },
    ]);
    await open(h, "/p/ai/inbox");
    const button = within(await card("AI-1: Board")).getByRole("button", {
      name: "Take recommended (3)",
    });
    // Answered elsewhere (MCP) after the inbox loaded: answering it again is a conflict.
    await h.service.answer(second?.id ?? "", "B", "mcp", "andy");

    await h.user.click(button);

    expect(await screen.findByRole("alert")).toBeTruthy();
    const byText = Object.fromEntries(
      (await h.tracker.listQuestions({ ticketId: t.id })).map((q) => [q.text, q.status]),
    );
    expect(byText).toEqual({ "First?": "answered", "Second?": "answered", "Third?": "open" });
    expect(question("Third?")).toBeTruthy();
  });

  it("GivenAnAnswerInFlight_WhenTheCardRenders_ThenEveryAnswerControlOnItIsLocked", async () => {
    // Holds answer requests until released, so the test sees the card mid-answer.
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const h = renderApp("/all/board", {
      beforeFetch: async (req) => {
        if (req.url.endsWith("/answer")) await held;
      },
    });
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await h.service.create("ai", readyStory, "andy");
    await askAsRun(h, t.id, "run1", [layout, colour]);
    await open(h, "/p/ai/inbox");
    const board = await card("AI-1: Board");

    await h.user.click(within(board).getByRole("button", { name: "Take recommended (2)" }));

    // Accept all runs: no single answer can race it (AI-30 review), nor a second accept all.
    const buttons = within(board).getAllByRole("button");
    await waitFor(() => expect(buttons.every((b) => (b as HTMLButtonElement).disabled)).toBe(true));
    release();
    await waitFor(() => expect(screen.queryByRole("article", { name: "AI-1: Board" })).toBeNull());
    const answers = await h.tracker.listQuestions({ ticketId: t.id });
    expect(answers.map((q) => q.answer)).toEqual(["List", "Blue"]);
  });

  it("GivenADoneTicketWithAQuestion_WhenTheInboxOpens_ThenItIsListedLastUnderFinishedWithQuestions", async () => {
    await twoTickets("/p/ai/inbox", async (h) => {
      const old = await h.service.create("ai", { type: "chore", title: "Old work" }, "andy");
      await h.service.move("ai", old.id, "done", "andy", { force: true });
      await h.service.ask("ai", old.id, { text: "Still needed?" }, "agent");
    });

    const stale = await screen.findByRole("region", { name: "Finished, questions left" });
    expect(within(stale).getByRole("button", { name: "AI-3: Old work" })).toBeTruthy();
    // The group says why it is here and what settles it; the heading and the place count it too.
    expect(within(stale).getByText(/Answer each question to clear it/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Stale" })).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Needs you 3");
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(screen.queryByText(/listed but not counted/)).toBeNull();
    expect(rows().at(-1)).toBe("AI-3: Old work");
    expect(within(await card("AI-3: Old work")).getByText("Done")).toBeTruthy();
  });

  it("GivenAFlaggedTicketWithoutQuestions_WhenTheInboxOpens_ThenItsCardSaysItIsFlagged", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await h.service.create("ai", readyStory, "andy");
    await h.service.flag("ai", t.id, "andy");
    await open(h, "/p/ai/inbox");

    const flagged = await card("AI-1: Board");
    expect(within(flagged).getByText(/No reason stored/)).toBeTruthy();
  });

  // AI-444 (ADR-0177): the row and the card say why the failed task needs Andy and what to do.
  it("GivenATicketAFailedTaskFlagged_WhenTheInboxOpens_ThenItsRowAndCardSayWhyAndWhatToDo", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await h.service.create("ai", readyStory, "andy");
    const reason = {
      kind: "task_failed" as const,
      step: "build" as const,
      runId: "run-1",
      reason: "Agent stopped: error_max_turns",
      logUrl: "https://github.com/o/r/actions/runs/1",
      at: "2026-12-01T05:00:00.000Z",
    };
    await h.tracker.updateTicket(
      "ai",
      t.id,
      { fields: { needsAttention: true, needsYouReason: reason } },
      "system",
    );
    await open(h, "/p/ai/inbox");

    const flagged = await card("AI-1: Board");
    const row = screen.getByRole("button", { name: "AI-1: Board" });
    expect(row.textContent).toContain("The build task failed: Agent stopped: error_max_turns");
    const why = within(flagged).getByRole("region", { name: "Why it needs you" });
    expect(within(why).getByText("The build task failed")).toBeTruthy();
    expect(within(why).getByText("Agent stopped: error_max_turns")).toBeTruthy();
    expect(within(why).getByRole("button", { name: "Start build task again" })).toBeTruthy();
    expect(
      within(why).getByRole("link", { name: "Open the build task" }).getAttribute("href"),
    ).toBe("/p/ai/runs/run-1");
    expect(within(why).getByRole("link", { name: "Task log" }).getAttribute("href")).toBe(
      reason.logUrl,
    );

    // The platform failed before the agent ran: it says so and offers no restart.
    await h.tracker.updateTicket(
      "ai",
      t.id,
      { fields: { needsAttention: true, needsYouReason: { ...reason, kind: "platform_failed" } } },
      "system",
    );
    await open(h, `/p/ai/t/AI-1`);
    const onTicket = await screen.findByRole("region", { name: "Why it needs you" });
    expect(
      within(onTicket).getByText("The platform failed before the build agent ran"),
    ).toBeTruthy();
    expect(
      within(onTicket).getByText(/Not your ticket's fault: the platform needs a fix,/),
    ).toBeTruthy();
    expect(within(onTicket).queryByRole("button", { name: /Start build task/ })).toBeNull();
    // AI-952: the button files a platform fix and the ticket waits on it.
    await h.user.click(within(onTicket).getByRole("button", { name: "Have the platform fix it" }));
    expect(await within(onTicket).findByText(/Platform fix AI-\d+ is filed/)).toBeTruthy();
    const held = (await h.tracker.getTicket("ai", t.id))!;
    expect(held).toMatchObject({
      needsAttention: false,
      blockedBy: [expect.stringMatching(/^AI-/)],
    });
  });

  // AI-473 (ADR-0189): a system flag says why and what to do, and a stuck Verifying ticket
  // offers the move that settles it.
  it("GivenATicketStuckInVerifying_WhenTheInboxAndTicketOpen_ThenTheySayWhyAndOfferMoveToDone", async () => {
    const h = renderApp("/all/board");
    const project = await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.updateProject(project.id, { deployKind: "cloud-run" });
    const t = await h.service.create("ai", readyStory, "andy");
    await h.service.move("ai", t.id, "ready_for_review", "andy", { force: true });
    await h.service.move("ai", t.id, "verifying", "andy");
    await h.tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "verifying_moved_by_hand",
            note: "In Verifying for over 2 hours after a hand move, so no deploy watch or post-deploy check looks at it.",
            at: "2026-12-02T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    await open(h, "/p/ai/inbox");

    const flagged = await card("AI-1: Board");
    const row = screen.getByRole("button", { name: "AI-1: Board" });
    expect(row.textContent).toContain(
      "Moved to Post-deploy check by hand, so no check looks at it",
    );
    const why = within(flagged).getByRole("region", { name: "Why it needs you" });
    expect(within(why).getByText(/after a hand move/)).toBeTruthy();
    expect(within(why).getByText(/If the change is live, move the ticket to Done/)).toBeTruthy();
    expect(within(why).queryByRole("link", { name: /^Open the .*task$/ })).toBeNull();

    await open(h, "/p/ai/t/AI-1");
    const onTicket = await screen.findByRole("region", { name: "Why it needs you" });
    await h.user.click(within(onTicket).getByRole("button", { name: "Move to Done" }));
    await waitFor(async () =>
      expect(await h.tracker.getTicket("ai", t.id)).toMatchObject({
        stage: "done",
        needsAttention: false,
      }),
    );
  });

  // AI-533: one filled primary per cause; a failed verify starts a fix build and links its
  // report, and the panel's next move steps back to outline.
  it("GivenAFailedVerify_WhenTheTicketOpens_ThenOneFilledFixBuildButtonAndTheReportLink", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await h.service.create("ai", readyStory, "andy");
    await h.service.move("ai", t.id, "ready", "andy");
    await h.service.move("ai", t.id, "in_progress", "system");
    await h.tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "verify_failed",
            note: "Verify task run-9 failed it: its report is on the timeline.",
            at: "2026-12-05T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    await open(h, "/p/ai/t/AI-1");
    const why = await screen.findByRole("region", { name: "Why it needs you" });
    const fix = within(why).getByRole("button", { name: "Start a fix build" });
    expect(fix.className).toContain("bg-primary");
    expect(
      within(why)
        .getByRole("link", { name: "Open the post-deploy check's report" })
        .getAttribute("href"),
    ).toBe("/p/ai/runs/run-9");
    expect(
      within(why)
        .getByText(/^What to do:/)
        .closest("p")?.className,
    ).not.toContain("text-muted-foreground");
    // AI-909: moves sit under Move…, so the box's button is the one filled.
    expect(screen.queryByRole("button", { name: "Move to Ready for review" })).toBeNull();
  });

  // AI-533: a step for Andy (todo) moves to Done from any stage: a forced move, with its reason.
  it("GivenATodoStepInProgress_WhenMoveToDoneIsPressed_ThenAForcedMoveToDoneWithTheBoxReason", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const t = await h.service.create("ai", readyStory, "andy");
    await h.service.move("ai", t.id, "ready", "andy");
    await h.service.move("ai", t.id, "in_progress", "system");
    await h.tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Rotate the key.",
            at: "2026-12-05T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    await open(h, "/p/ai/t/AI-1");
    const why = await screen.findByRole("region", { name: "Why it needs you" });
    const done = within(why).getByRole("button", { name: "Move to Done" });
    expect(done.className).toContain("bg-primary");
    await h.user.click(done);
    await waitFor(async () =>
      expect(await h.tracker.getTicket("ai", t.id)).toMatchObject({
        stage: "done",
        needsAttention: false,
      }),
    );
    const moved = (await h.tracker.listEvents("ai", t.id)).findLast(
      (e) => e.kind === "stage_changed",
    );
    expect(moved?.data).toMatchObject({ to: "done", forced: true });
    expect(JSON.stringify(moved)).toContain("Moved to Done from the Needs-you box");
  });

  // AI-1543: a row the removed Tolerance guard left in Backlog still has a button that closes it.
  it("GivenALeftoverToleranceRow_WhenMoveToDoneIsPressed_ThenItClosesAndTheToleranceStays", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.tracker.updateProject("ai", { autoBuildMaxSize: "S" });
    const t = await h.tracker.createTicket(
      "ai",
      {
        title: "Tolerance lowered: an outcome number crossed its line",
        type: "chore",
        needsAttention: true,
        needsYouReason: {
          kind: "system",
          cause: "tolerance_lowered",
          note: "Needs you: reverts of agent PRs were 2.",
          at: "2026-12-21T09:00:00.000Z",
        },
      },
      "system",
    );
    await open(h, "/p/ai/t/AI-1");
    const why = await screen.findByRole("region", { name: "Why it needs you" });
    expect(within(why).queryByRole("button", { name: /restore/i })).toBeNull();
    await h.user.click(within(why).getByRole("button", { name: "Move to Done" }));
    await waitFor(async () =>
      expect(await h.tracker.getTicket("ai", t.id)).toMatchObject({
        stage: "done",
        needsAttention: false,
      }),
    );
    expect((await h.tracker.getProject("ai"))!.autoBuildMaxSize).toBe("S");
  });

  // AI-683: rows sit under their kind of ask, every project's together; each row names its key.
  it("GivenAllProjects_WhenTheInboxOpens_ThenEveryProjectsQuestionsSitUnderAnswerAndApprove", async () => {
    const h = await twoTickets("/all/inbox", async (h) => {
      await h.tracker.createProject({ name: "Ops", key: "OPS" });
      const backups = await h.service.create("ops", { type: "chore", title: "Backups" }, "andy");
      await h.service.ask("ops", backups.id, { text: "Daily?", suggestedAnswer: "Yes" }, "agent");
    });

    const decide = await screen.findByRole("region", { name: "Answer and approve" });
    await waitFor(() =>
      expect(within(decide).getByRole("heading").textContent).toBe("Answer and approve 3"),
    );
    expect(within(decide).getByRole("button", { name: "OPS-1: Backups" })).toBeTruthy();
    expect(within(decide).getByRole("button", { name: "AI-1: Board" })).toBeTruthy();

    const backups = await card("OPS-1: Backups");
    await h.user.click(within(backups).getByRole("button", { name: /^Yes/ }));
    await waitFor(() =>
      expect(within(decide).getByRole("heading").textContent).toBe("Answer and approve 2"),
    );
    expect(screen.getByRole("link", { name: "Inbox 2 waiting on you" })).toBeTruthy();
  });

  // AI-683: a merge waits above questions; a failed task and a platform failure below them.
  it("GivenAFailedTaskAPlatformFailureAndAQuestion_WhenTheInboxOpens_ThenTheQuestionComesFirst", async () => {
    const h = renderApp("/all/board");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    const at = "2026-12-08T00:00:00.000Z";
    const flag = async (title: string, platform: boolean) => {
      const t = await h.service.create("ai", { ...readyStory, title }, "andy");
      await h.tracker.updateTicket(
        "ai",
        t.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: {
              kind: platform ? ("platform_failed" as const) : ("task_failed" as const),
              step: "build" as const,
              runId: `run-${title}`,
              reason: "It failed",
              logUrl: null,
              at,
            },
          },
        },
        "system",
      );
    };
    await flag("Sandbox", true);
    await flag("Tests", false);
    const asked = await h.service.create("ai", { type: "chore", title: "Asked" }, "andy");
    await h.service.ask("ai", asked.id, { text: "Which?" }, "agent");
    await open(h, "/p/ai/inbox");

    const failed = await screen.findByRole("region", { name: "Failed work" });
    const platform = screen.getByRole("region", { name: "Platform problems" });
    expect(within(failed).getByRole("button", { name: "AI-2: Tests" })).toBeTruthy();
    expect(within(platform).getByRole("button", { name: "AI-1: Sandbox" })).toBeTruthy();
    expect(within(platform).getByText(/starting again won't help/)).toBeTruthy();
    expect(rows()).toEqual(["AI-3: Asked", "AI-2: Tests", "AI-1: Sandbox"]);
  });

  it("GivenATicketsOnlyQuestion_WhenItIsAnsweredAndItsRowAndDetailLeave_ThenTheToastStillShows", async () => {
    const h = await twoTickets();
    render(<Toaster />);
    const panel = await card("AI-2: Panel");
    await h.user.click(within(panel).getByRole("button", { name: "Andy" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "AI-2: Panel" })).toBeNull());
    expect(screen.queryByRole("article", { name: "AI-2: Panel" })).toBeNull();
    expect(await screen.findByText("Answered AI-2: Panel")).toBeTruthy();
  });

  it("GivenAnAnswer_WhenTheApiTakesIt_ThenAToastConfirmsItWithoutUndo", async () => {
    const h = await twoTickets();
    render(<Toaster />);
    await h.user.click(
      within(question("Which layout?") as HTMLElement).getByRole("button", { name: "Columns" }),
    );

    // The API can't withdraw an answer, so the toast offers no Undo (AI-371).
    const title = await screen.findByText("Answered AI-1: Board");
    expect(title.parentElement?.textContent).toBe("Answered AI-1: BoardColumns");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("GivenAcceptAll_WhenItFinishes_ThenOneToastSaysHowManyWereAccepted", async () => {
    const h = await twoTickets();
    render(<Toaster />);
    await h.user.click(
      within(await card("AI-1: Board")).getByRole("button", { name: "Take recommended (2)" }),
    );

    expect(await screen.findByText("2 recommended answers taken")).toBeTruthy();
    expect(screen.getAllByText("Answered AI-1: Board")).toHaveLength(1);
  });

  it("GivenThePickedTicketsLastQuestionIsAnswered_WhenItLeaves_ThenTheNextRowIsPicked", async () => {
    const h = await twoTickets();
    await h.user.click(
      within(await card("AI-1: Board")).getByRole("button", { name: "Take recommended (2)" }),
    );

    expect(await screen.findByRole("article", { name: "AI-2: Panel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "AI-2: Panel" }).getAttribute("aria-current")).toBe(
      "true",
    );
  });

  it("GivenADesktopInbox_WhenItOpens_ThenTheFirstItemShowsWithoutAClickAndItsPlace", async () => {
    await twoTickets();

    expect(await screen.findByRole("article", { name: "AI-1: Board" })).toBeTruthy();
    expect(screen.getByText("1 of 2")).toBeTruthy();
    // AI-1007: the place counts the rows listed, which differs from the Needs-you number
    // (a ticket's questions are one row), so it says so.
    expect(screen.getByText("in this list")).toBeTruthy();
    expect(screen.queryByText(/listed but not counted/)).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Place in the inbox" })).toBeTruthy();
    // Opening steals no focus.
    expect(document.activeElement).toBe(document.body);
  });

  it("GivenAcceptAll_WhenItAnswersTwoQuestions_ThenTheCacheRefetchesOnceNotPerAnswer", async () => {
    const h = await twoTickets();
    const invalidate = vi.spyOn(h.queryClient, "invalidateQueries");
    await h.user.click(
      within(await card("AI-1: Board")).getByRole("button", { name: "Take recommended (2)" }),
    );

    await waitFor(() => expect(screen.queryByRole("article", { name: "AI-1: Board" })).toBeNull());
    // AI-898: one refetch for the batch.
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it("GivenThePickedItemIsSettled_WhenItLeaves_ThenTheNextIsPickedAndFocusedSoKeysCarryOn", async () => {
    const h = await twoTickets();
    await h.user.click(
      within(await screen.findByRole("article", { name: "AI-1: Board" })).getByRole("button", {
        name: "Take recommended (2)",
      }),
    );

    expect(await screen.findByRole("article", { name: "AI-2: Panel" })).toBeTruthy();
    expect(screen.getByText("1 of 1")).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "AI-2: Panel" })),
    );
  });

  it("GivenTheLastItemIsSettled_WhenTheInboxEmpties_ThenAnAllClearSaysWhatRunsOnItsOwn", async () => {
    const h = await twoTickets();
    await h.user.click(
      within(await screen.findByRole("article", { name: "AI-1: Board" })).getByRole("button", {
        name: "Take recommended (2)",
      }),
    );
    const panel = await screen.findByRole("article", { name: "AI-2: Panel" });
    await h.user.click(within(panel).getByRole("button", { name: /Nobody/ }));

    const clear = await screen.findByRole("region", { name: "All clear" });
    expect(await within(clear).findByText("Nothing is running.")).toBeTruthy();
  });

  it("GivenAPhone_WhenTheInboxOpens_ThenOneDecisionShowsWithItsPlaceInTheQueue", async () => {
    emulateWidth(true);
    const h = await twoTickets();

    const board = await screen.findByRole("article", { name: "AI-1: Board" });
    expect(screen.getByText("1 of 2 · question 1 of 2")).toBeTruthy();
    expect(screen.getByText("in this list")).toBeTruthy();
    expect(screen.queryByText(/listed but not counted/)).toBeNull();
    // One decision: the first question only, and no list of rows.
    expect(within(board).getAllByRole("listitem", { name: /^Question:/ })).toHaveLength(1);
    expect(rows()).toEqual([]);
    expect(screen.getByRole("button", { name: "Previous" })).toHaveProperty("disabled", true);

    await h.user.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("article", { name: "AI-2: Panel" })).toBeTruthy();
    expect(screen.getByText("2 of 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty("disabled", true);
  });

  describe("question format (AI-73)", () => {
    const formatted: NewQuestion = {
      text: "Should agent evals in CI (AI-6: Agent evals v1) bill Andy's subscription?",
      context:
        "Agent evals replay fixed tickets to catch regressions. Today nothing runs them. CI needs a way to pay before the workflow lands.",
      choices: [
        { label: "API key", consequence: "Pay per call; needs a new secret." },
        { label: "Subscription", consequence: "No new spend; shares the weekly quota." },
      ],
      options: ["API key", "Subscription"],
      recommendation: { answer: "Subscription", reason: "No new secret, no new bill." },
      suggestedAnswer: "Subscription",
      assumptions: ["Subscription"],
    };

    it("GivenAFormattedQuestion_WhenTheInboxShowsIt_ThenQuestionContextOptionsWithConsequencesThenRecommendation", async () => {
      const h = renderApp("/all/board");
      await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
      const t = await h.service.create("ai", readyStory, "andy", { upNext: true });
      await askAsRun(h, t.id, "run1", [formatted]);
      await open(h, "/p/ai/inbox");

      const item = within(await card("AI-1: Board")).getByRole("listitem", {
        name: `Question: ${formatted.text}`,
      });
      const context = within(item).getByLabelText("Context");
      const answers = within(item).getByRole("list", { name: "Answers" });
      const recommendation = within(item).getByLabelText("Recommendation");
      expect(context.textContent).toBe(formatted.context);
      // The recommended option first, each with what choosing it does.
      expect(
        within(answers)
          .getAllByRole("listitem")
          .map((li) => li.textContent),
      ).toEqual([
        "1SubscriptionRecommendedNo new spend; shares the weekly quota.",
        "2API keyPay per call; needs a new secret.",
      ]);
      expect(recommendation.textContent).toBe(
        "Recommended: Subscription. No new secret, no new bill.",
      );
      // Reading order: line, context, options, recommendation.
      const text = item.textContent ?? "";
      const at = (s: string) => text.indexOf(s);
      expect(at(formatted.text)).toBeLessThan(at(formatted.context!));
      expect(at(formatted.context!)).toBeLessThan(at("Pay per call"));
      expect(at("Pay per call")).toBeLessThan(at("Recommended: Subscription."));

      await h.user.click(within(answers).getByRole("button", { name: /^API key/ }));
      await waitFor(() => expect(question(formatted.text)).toBeNull());
      const [answered] = await h.tracker.listQuestions({ ticketId: t.id });
      expect(answered?.answer).toBe("API key");
    });

    it("GivenARecommendationNamingATicket_WhenTheInboxShowsIt_ThenTheKeyIsATicketLink", async () => {
      // AI-1037: keys in recommendations and option consequences link, with the hover card.
      const h = renderApp("/all/board");
      await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
      const t = await h.service.create("ai", readyStory, "andy", { upNext: true });
      await askAsRun(h, t.id, "run1", [
        {
          ...formatted,
          choices: [
            { label: "API key", consequence: "Waits for AI-1 (the board) to land." },
            { label: "Subscription", consequence: "No new spend; shares the weekly quota." },
          ],
          recommendation: { answer: "Leave billing to AI-1 (the board)", reason: "Smaller." },
        },
      ]);
      await open(h, "/p/ai/inbox");

      const item = within(await card("AI-1: Board")).getByRole("listitem", {
        name: `Question: ${formatted.text}`,
      });
      const recommendation = within(item).getByLabelText("Recommendation");
      expect(within(recommendation).getByRole("link", { name: "AI-1" }).getAttribute("href")).toBe(
        "/p/ai/t/AI-1",
      );
      const answers = within(item).getByRole("list", { name: "Answers" });
      expect(within(answers).getByRole("link", { name: "AI-1" })).toBeTruthy();
    });

    it("GivenAFormattedQuestion_WhenTheTicketPageShowsIt_ThenContextOptionsWithConsequencesAndRecommendation", async () => {
      const h = renderApp("/all/board");
      await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
      const t = await h.service.create("ai", readyStory, "andy");
      await askAsRun(h, t.id, "run1", [formatted]);
      await open(h, "/p/ai/t/AI-1");

      const item = await screen.findByRole(
        "article",
        { name: `Question: ${formatted.text}` },
        PAGE_LOAD,
      );
      expect(within(item).getByLabelText("Context").textContent).toBe(formatted.context);
      const options = within(item).getByRole("list", { name: "Options" });
      expect(
        within(options)
          .getAllByRole("listitem")
          .map((li) => li.textContent),
      ).toEqual([
        "API keyPay per call; needs a new secret.",
        "Subscription (recommended)No new spend; shares the weekly quota.",
      ]);
      expect(within(item).getByLabelText("Recommendation").textContent).toBe(
        "Recommended: Subscription. No new secret, no new bill.",
      );
    });

    it("GivenAQuestionStoredBeforeTheFormat_WhenTheInboxShowsIt_ThenNoContextOrRecommendationAppears", async () => {
      await twoTickets();
      const item = within(await card("AI-1: Board")).getByRole("listitem", {
        name: "Question: Which layout?",
      });
      expect(within(item).queryByLabelText("Context")).toBeNull();
      expect(within(item).queryByLabelText("Recommendation")).toBeNull();
      expect(within(item).getByRole("group", { name: "Answers" })).toBeTruthy();
    });
  });
});

describe("Attention badge in the inbox (AI-1048)", () => {
  it("GivenAScoredTicket_WhenPicked_ThenItsCardShowsTheBadgeAndAnUnscoredOneDoesNot", async () => {
    await twoTickets("/p/ai/inbox", async (h) => {
      const board = (await h.tracker.listTickets("ai", {})).find((t) => t.title === "Board")!;
      await h.tracker.updateTicket(
        "ai",
        board.id,
        { fields: { risk: "high", riskReason: "touches auth" } },
        "system",
      );
    });
    const scored = await card("AI-1: Board");
    expect(within(scored).getByRole("button", { name: "high attention" })).toBeTruthy();
    const unscored = await card("AI-2: Panel");
    expect(unscored.querySelector("[data-attention]")).toBeNull();
  });
});
