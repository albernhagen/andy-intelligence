import { describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import type { Workflow } from "@andy/contracts";
import { WorkflowStrip } from "@/components/WorkflowStrip";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/**
 * AI-536: the ticket and epic page's workflow strip against the in-process API (the project
 * mapping, auto-plan, deep links), and the strip's external links and running timer.
 */

const AT = "2026-11-26T00:00:00.000Z";

async function seeded(autoPlan = false) {
  const h = renderApp("/");
  await h.tracker.createProject({ name: "AI", key: "AI" });
  // New projects start with auto-plan on (AI-546); a stored one may have it off.
  await h.tracker.updateProject("ai", { autoPlan });
  await h.milestones.create({
    id: "m4",
    projectId: "ai",
    name: "M4: Epics",
    outcome: "Epics work",
    order: 4,
    status: "approved",
    createdAt: AT,
    updatedAt: AT,
  });
  const epic = await h.service.create("ai", { type: "epic", title: "Backups" }, "andy");
  await h.tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m4" } }, "andy");
  await h.queryClient.invalidateQueries();
  return { h, epic };
}

async function strip(h: ReturnType<typeof renderApp>, key: string) {
  await h.router.navigate({ to: `/p/ai/t/${key}` });
  return screen.findByRole("region", { name: "Workflow" }, PAGE_LOAD);
}

describe("ticket page workflow strip (AI-536)", () => {
  it("GivenAnEmptyEpicInAnApprovedMilestone_WhenOpened_ThenAndysButtonDeepLinksToTheBreakdown", async () => {
    const { h, epic } = await seeded();
    const s = await strip(h, epic.key);
    expect(s.getAttribute("data-workflow-actor")).toBe("andy");
    expect(s.getAttribute("data-workflow-step")).toBe("draft");
    const link = within(s).getByRole("link", { name: "Draft tickets" });
    expect(link.getAttribute("href")).toBe(`/p/ai/t/${epic.key}#breakdown`);
    expect(within(s).getByText("Your move:")).toBeTruthy();
  });

  it("GivenAutoPlanOn_WhenTheEpicHasNoTickets_ThenTheStripSaysAutoPlanDraftsAndOffersNoButton", async () => {
    const { h, epic } = await seeded(true);
    const s = await strip(h, epic.key);
    expect(s.getAttribute("data-workflow-actor")).toBe("system");
    expect(within(s).getByText(/auto-plan drafts them/)).toBeTruthy();
    expect(within(s).queryByRole("link", { name: "Draft tickets" })).toBeNull();
  });

  it("GivenAStory_WhenOpened_ThenItsStripShowsTheRefineStep", async () => {
    const { h } = await seeded();
    const t = await h.service.create("ai", { type: "feature", title: "One" }, "andy");
    const s = await strip(h, t.key);
    expect(within(s).getByText("Refine").getAttribute("aria-current")).toBe("step");
  });
});

describe("WorkflowStrip", () => {
  const base: Workflow = {
    steps: [
      { key: "review", label: "Review", state: "current" },
      { key: "done", label: "Done", state: "todo" },
    ],
    current: "review",
    actor: "andy",
    headline: "PR #7 is open.",
    action: { label: "Review PR #7", href: "https://github.com/o/r/pull/7" },
    next: "Merging moves it to Done.",
    running: null,
    questions: null,
  };

  it("GivenAnHttpsAction_WhenRendered_ThenItOpensInANewTabWithoutReferrer", () => {
    render(<WorkflowStrip workflow={base} />);
    const a = screen.getByRole("link", { name: "Review PR #7" });
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noreferrer");
    expect(screen.getByText(/Merging moves it to Done/)).toBeTruthy();
  });

  it("GivenARun_WhenTimePasses_ThenItsElapsedTimeTicksAndCompactHidesThen", () => {
    vi.useFakeTimers({ now: new Date("2026-12-05T06:00:00.000Z") });
    try {
      render(
        <WorkflowStrip
          compact
          workflow={{
            ...base,
            actor: "system",
            action: null,
            running: { label: "Claude is drafting", since: "2026-12-05T05:59:00.000Z", href: null },
            questions: { required: 2, optional: 1 },
          }}
        />,
      );
      expect(screen.getByText("Nothing for you:")).toBeTruthy();
      expect(screen.getByText("2 required")).toBeTruthy();
      expect(screen.queryByText(/Merging moves it to Done/)).toBeNull();
      const before = screen.getByText(/Claude is drafting/).textContent;
      act(() => void vi.advanceTimersByTime(61_000));
      expect(screen.getByText(/Claude is drafting/).textContent).not.toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
