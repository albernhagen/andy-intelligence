import { describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { readyStory, renderApp } from "@/test/harness";
import { pick } from "@/test/pick";
import { toast } from "@/components/ui/toast";

/**
 * AI-375: the ticket and epic panels on direction A: no native select or checkbox anywhere in
 * the panel (Move…, How it runs and the force form opened too), and a toast with Undo after each
 * save.
 */

vi.mock("@/components/ui/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/toast")>()),
  toast: vi.fn(() => 1),
}));

async function openPanel(fields: Record<string, unknown>) {
  const h = renderApp();
  await h.tracker.createProject({ name: "AI", key: "AI" });
  const ticket = await h.service.create("ai", { title: "Board", ...fields }, "andy");
  await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
  const panel = await screen.findByRole("dialog", { name: new RegExp(`^${ticket.key}: `) });
  return { h, ticket, panel };
}

/** Opens every folded part of the panel, so the check sees all its controls. */
async function openEverything(h: ReturnType<typeof renderApp>, panel: HTMLElement) {
  // An epic has no moves (ADR-0164): its stage follows its tickets.
  if (within(panel).queryByRole("button", { name: "Move…" })) {
    await h.user.click(within(panel).getByRole("button", { name: "Move…" }));
    await h.user.click(within(panel).getByRole("button", { name: "Force move…" }));
  }
  const howItRuns = within(panel).getByRole("group", { name: "How it runs" });
  await h.user.click(howItRuns.querySelector("summary")!);
  await within(howItRuns).findByRole("radiogroup", { name: "Worker" });
}

/** Native selects and boxes a person can use: Radix's hidden form shims (`aria-hidden`) aren't. */
const nativeControls = (root: HTMLElement) =>
  [...root.querySelectorAll("select, input[type=checkbox], input[type=radio]")]
    .filter((el) => el.getAttribute("aria-hidden") !== "true")
    .map((el) => el.outerHTML.slice(0, 80));

describe("the header's PR line", () => {
  async function withPr(state: "open" | "merged", inReview = false, mergeFailed = false) {
    const h = renderApp();
    await h.tracker.createProject({
      name: "AI",
      key: "AI",
      repos: ["albernhagen/andy-intelligence"],
    });
    const ticket = await h.service.create("ai", readyStory, "andy");
    if (inReview) {
      for (const to of ["ready", "in_progress", "ready_for_review"] as const) {
        // In progress is the build's move (AI-679), as a started build makes it.
        await h.service.move("ai", ticket.id, to, to === "in_progress" ? "system" : "andy");
      }
    }
    await h.tracker.linkPullRequest(
      "ai",
      ticket.id,
      { number: 88, url: "https://github.com/albernhagen/andy-intelligence/pull/88", state },
      "agent",
    );
    if (mergeFailed) {
      await h.tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: {
              kind: "system",
              cause: "merge_failed",
              note: "the merge queue dropped PR #88: it conflicts with the default branch",
              at: "2026-12-03T16:00:00.000Z",
            },
          },
        },
        "system",
      );
    }
    await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
    const panel = await screen.findByRole("dialog", { name: /^AI-1: / });
    await within(panel).findByRole("status", { name: "Status" });
    return panel;
  }

  it("GivenAnOpenPrInReview_WhenThePanelOpens_ThenTheHeaderSaysItWaitsAndTheRowLinksToIt", async () => {
    const panel = await withPr("open", true);
    expect(await within(panel).findByText("PR #88 waits for you")).toBeTruthy();
    expect(
      within(panel).getByRole("link", { name: "Review and merge PR #88 on GitHub" }),
    ).toBeTruthy();
  });

  // AI-1243: the strip says "Nothing for you: Building", so the header must not say otherwise.
  it("GivenAnOpenPrOnATicketNotInReview_WhenThePanelOpens_ThenTheHeaderDoesNotSayItWaits", async () => {
    const panel = await withPr("open");
    await within(panel).findByRole("link", { name: "Open PR #88" });
    expect(within(panel).queryByText(/waits for you/)).toBeNull();
  });

  // AI-505: the header line and the Needs-you box both lead to where it is settled.
  it("GivenItsPrCouldNotMerge_WhenThePanelOpens_ThenTheHeaderAndTheBoxLinkToThePr", async () => {
    const PR = "https://github.com/albernhagen/andy-intelligence/pull/88";
    const panel = await withPr("open", true, true);
    const header = await within(panel).findByRole("link", { name: "PR #88 waits for you" });
    expect(header.getAttribute("href")).toBe(PR);
    const why = within(panel).getByRole("region", { name: "Why it needs you" });
    const link = await within(why).findByRole("link", { name: "Open PR #88" });
    expect(link.getAttribute("href")).toBe(PR);
    // AI-533: the PR is the box's one filled primary; AI-909: moves sit under Move….
    expect(link.className).toContain("bg-primary");
    expect(within(panel).queryByRole("button", { name: /^Move to / })).toBeNull();
  });

  // AI-909: a cause on the PR with no PR known yet has no box primary, and no move is filled.
  it("GivenACauseOnThePrWithNoPrKnown_WhenThePanelOpens_ThenNoButtonIsFilled", async () => {
    const h = renderApp();
    await h.tracker.createProject({
      name: "AI",
      key: "AI",
      repos: ["albernhagen/andy-intelligence"],
    });
    const ticket = await h.service.create("ai", readyStory, "andy");
    await h.tracker.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "merge_hold",
            note: "n",
            at: "2026-12-05T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
    const panel = await screen.findByRole("dialog", { name: /^AI-1: / });
    const why = await within(panel).findByRole("region", { name: "Why it needs you" });
    // AI-647: only "Chat about this", an outline button.
    expect(
      within(why)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Chat about this"]);
    expect(within(why).queryByRole("link")).toBeNull();
    await within(panel).findByRole("region", { name: "Workflow" });
    expect(panel.querySelectorAll("button.bg-primary, a.bg-primary")).toHaveLength(0);
  });

  // AI-653: a failed task names its cause and evidence; a platform cause offers no restart.
  it("GivenABuildTheExecutorRefused_WhenThePanelOpens_ThenTheCauseShowsAndNoRestart", async () => {
    const h = renderApp();
    await h.tracker.createProject({
      name: "AI",
      key: "AI",
      repos: ["albernhagen/andy-intelligence"],
    });
    const ticket = await h.service.create("ai", readyStory, "andy");
    await h.tracker.updateTicket(
      "ai",
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "platform_failed",
            step: "build",
            runId: "run-1",
            reason: "The publish job failure: the change was not pushed or no PR was opened.",
            logUrl: "https://github.com/albernhagen/andy-intelligence/actions/runs/7",
            at: "2026-12-08T00:00:00.000Z",
            failure: {
              cause: "executor_limit",
              evidence: "The change is 23178325 bytes; the cap is 5242880",
              platform: true,
            },
          },
        },
      },
      "system",
    );
    await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
    const panel = await screen.findByRole("dialog", { name: /^AI-1: / });
    const why = await within(panel).findByRole("region", { name: "Why it needs you" });
    expect(within(why).getByText("The platform refused the build task's change")).toBeTruthy();
    expect(
      within(why).getByText(
        (_, el) =>
          el?.tagName === "P" &&
          !!el.textContent.startsWith("Cause: Platform limit · the platform's fault"),
      ),
    ).toBeTruthy();
    expect(within(why).getByText("The change is 23178325 bytes; the cap is 5242880")).toBeTruthy();
    expect(within(why).queryByRole("button", { name: /Start build task/ })).toBeNull();
    // AI-952: the primary has the platform fixed; the log stays a secondary link.
    expect(within(why).getByRole("button", { name: "Have the platform fix it" })).toBeTruthy();
    expect(within(why).getByRole("link", { name: "Task log" })).toBeTruthy();
  });

  it("GivenAnOpenPrOnATicketInReview_WhenThePanelOpens_ThenItLinksToMergeOnGitHub", async () => {
    const panel = await withPr("open", true);
    expect(
      await within(panel).findByRole("link", { name: "Review and merge PR #88 on GitHub" }),
    ).toBeTruthy();
    // AI-1284: one link to the PR, and no in-app merge.
    expect(within(panel).queryByRole("link", { name: "Open PR #88" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: /^Merge PR/ })).toBeNull();
  });

  it("GivenAnOpenPrOnATicketNotInReview_WhenThePanelOpens_ThenNoMergeIsOffered", async () => {
    const panel = await withPr("open");
    await within(panel).findByRole("link", { name: "Open PR #88" });
    expect(within(panel).queryByRole("button", { name: /^Merge PR/ })).toBeNull();
  });

  it("GivenAMergedPr_WhenThePanelOpens_ThenNeitherTheLineNorTheLinkShows", async () => {
    const panel = await withPr("merged");
    await within(panel).findByRole("region", { name: "Next" });
    expect(within(panel).queryByText(/waits for you/)).toBeNull();
    expect(within(panel).queryByRole("link", { name: /Open PR/ })).toBeNull();
  });
});

describe("ticket and epic panel on the new design", () => {
  it("GivenATicketPanel_WhenEveryPartIsOpen_ThenNoControlIsANativeSelectOrCheckbox", async () => {
    const { h, panel } = await openPanel(readyStory);
    await openEverything(h, panel);

    expect(nativeControls(panel)).toEqual([]);
    expect(within(panel).getByRole("combobox", { name: "Type" })).toBeTruthy();
    expect(within(panel).getByRole("combobox", { name: "Force to" })).toBeTruthy();
  });

  it("GivenAnEpicPanel_WhenEveryPartIsOpen_ThenNoControlIsANativeSelectOrCheckbox", async () => {
    const { h, panel } = await openPanel({ type: "epic", title: "Roadmap" });
    await within(panel).findByRole("region", { name: "Outcome" });
    await openEverything(h, panel);

    expect(nativeControls(panel)).toEqual([]);
  });

  it("GivenATicket_WhenThePanelOpens_ThenTheKeySitsAboveATitleAndTheDecisionLeads", async () => {
    const { panel } = await openPanel(readyStory);

    const heading = within(panel).getByRole("heading", { level: 2 });
    expect(heading.textContent).toMatch(/^AI-1: Board/);
    const next = within(panel).getByRole("region", { name: "Next" });
    expect(next.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(next).getByRole("button", { name: "Move…" })).toBeTruthy();
    // AI-909: a met Ready checklist shows nothing; only its gaps show, as one line.
    expect(within(next).queryByLabelText("Ready checklist missing")).toBeNull();
  });

  it("GivenARailField_WhenAndyChangesIt_ThenItSavesAndAToastOffersUndo", async () => {
    const { h, ticket, panel } = await openPanel({ type: "feature" });
    vi.mocked(toast).mockClear();

    await pick(h.user, within(panel).getByRole("combobox", { name: "Size" }), "L · large");

    await waitFor(async () => expect((await h.tracker.getTicket("ai", ticket.id))?.size).toBe("L"));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Saved Size on AI-1" })),
    );
    const { undo } = vi.mocked(toast).mock.calls.at(-1)![0];
    expect(undo).toBeTypeOf("function");

    await undo!();

    await waitFor(async () =>
      expect((await h.tracker.getTicket("ai", ticket.id))?.size).toBeNull(),
    );
    // Undo is itself not undoable: its toast has no Undo, so it can't ping-pong.
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(vi.mocked(toast).mock.calls[1]![0].undo).toBeUndefined();
  });

  it("GivenTwoSavesToOneField_WhenAndyUndoesTheFirst_ThenItRefusesAndKeepsTheLaterEdit", async () => {
    const { h, ticket, panel } = await openPanel(readyStory);
    const group = within(panel).getByRole("group", { name: "How it runs" });
    await h.user.click(group.querySelector("summary")!);
    const overrides = await within(group).findByRole("region", { name: "Overrides" });
    vi.mocked(toast).mockClear();

    // Both write the one `overrides` field: Undo on the first would also drop the second.
    await pick(h.user, within(overrides).getByRole("combobox", { name: "Tier" }), "cheap (pinned)");
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    await pick(h.user, within(overrides).getByRole("combobox", { name: "Autonomy" }), "gated");
    await waitFor(async () =>
      expect((await h.tracker.getTicket("ai", ticket.id))?.overrides).toMatchObject({
        tier: "cheap",
        autonomy: "gated",
      }),
    );
    const firstUndo = vi.mocked(toast).mock.calls[0]![0].undo!;

    expect(() => firstUndo()).toThrow(/changed again since/);

    expect((await h.tracker.getTicket("ai", ticket.id))?.overrides).toMatchObject({
      tier: "cheap",
      autonomy: "gated",
    });
  });
});
