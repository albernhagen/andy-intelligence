import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { DraftedTicket, PlanChange, PlanChangeView } from "@andy/contracts";
import { ApiContext, createApi } from "@/lib/api";
import { makeQueryClient } from "@/lib/query-client";
import { PlanChangeBody } from "@/pages/PlanChangePage";
import { renderApp } from "@/test/harness";

/** AI-774: the plan change page, against a fetch that answers the plan change read. */

const ticket: DraftedTicket = {
  title: "Show the plan change",
  type: "feature",
  size: "S",
  sizeReason: "One page",
  body: "Why",
  acceptanceCriteria: ["It shows"],
  touches: [],
  blockedBy: [],
};

const planChange = (over: Partial<PlanChange>): PlanChange => ({
  status: "proposed",
  proposal: {
    overview: { what: "A plan page", why: "Edits become work", how: "One model turn" },
    summary: "Plan the edits",
    milestones: [
      {
        action: "add",
        milestoneId: null,
        name: "Steering",
        outcome: "Andy steers from the docs",
        epics: [
          { title: "Plan change page", outcome: "It shows" },
          { title: "Later epic", outcome: "Later" },
        ],
      },
    ],
    ticketsFor: { kind: "new" },
    tickets: [ticket],
    questions: [
      {
        question: "Which page first?",
        context: "Order",
        required: true,
        options: [
          { label: "Product", consequence: "Product first" },
          { label: "Architecture", consequence: "Architecture first" },
        ],
        recommendation: { answer: "Product", reason: "It leads" },
      },
    ],
  },
  sections: [],
  answers: {},
  reason: null,
  proposedBy: "andy",
  proposedAt: "2026-12-14T00:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  created: null,
  approvalLeaseUntil: null,
  updatedAt: "2026-12-14T00:00:00.000Z",
  ...over,
});

function renderPage(view: PlanChangeView) {
  const fetch = vi.fn(async (request: Request) => {
    if (request.method === "GET" && request.url.endsWith("/plan-change"))
      return Response.json(view);
    return Response.json({ kind: "failed", reason: "still down" });
  });
  const api = createApi({ baseUrl: "http://test", getToken: async () => null, fetch });
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <ApiContext.Provider value={api}>
        <PlanChangeBody projectId="ai" />
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  return fetch;
}

const view = (over: Partial<PlanChangeView>): PlanChangeView => ({
  planChange: planChange({}),
  pendingEdits: 2,
  blocked: null,
  openRequired: 1,
  outOfDate: false,
  ...over,
});

describe("PlanChangePage", () => {
  it("shows the proposal with Approve off while a required question is open", async () => {
    renderPage(view({}));
    const approve = await screen.findByRole("button", { name: "Approve plan change" });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Answer 1 required question to approve.")).toBeTruthy();
    // Required questions start unpicked.
    expect(screen.getByRole("button", { name: /Product/ }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.getByText("Steering")).toBeTruthy();
    expect(screen.getByText("Show the plan change")).toBeTruthy();
    expect(screen.getByText("Tickets drafted when it comes up.")).toBeTruthy();
  });

  it("turns Approve on once every required question is answered", async () => {
    renderPage(view({ planChange: planChange({ answers: { "0": "Product" } }), openRequired: 0 }));
    const approve = await screen.findByRole("button", { name: "Approve plan change" });
    expect((approve as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows why drafting stopped, keeps the edits and offers Try again", async () => {
    const fetch = renderPage(
      view({
        planChange: planChange({ status: "failed", proposal: null, reason: "the model timed out" }),
        openRequired: 0,
      }),
    );
    expect(await screen.findByText("Drafting stopped")).toBeTruthy();
    expect(screen.getByText("the model timed out")).toBeTruthy();
    expect(screen.getByText("Your edits are kept.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() =>
      expect(
        fetch.mock.calls.some(([r]) => r.method === "POST" && r.url.endsWith("/plan-change/draft")),
      ).toBe(true),
    );
  });

  it("offers Finish approval for an approval that stopped part way, with its progress", async () => {
    // AI-896: queued an hour ago, no lease: nothing runs it any more.
    const fetch = renderPage(
      view({
        planChange: planChange({
          status: "approving",
          decidedBy: "user:andy",
          decidedAt: "2026-12-14T00:00:00.000Z",
          created: {
            pullRequest: null,
            milestoneIds: ["m1"],
            epicIds: [],
            ticketIds: [],
            sentOn: false,
          },
          approvalQueuedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        }),
        openRequired: 0,
      }),
    );
    expect(await screen.findByText("Approval stopped part way")).toBeTruthy();
    expect(
      screen.getByText(/1 of 1 milestones, 0 of 2 epics, 0 of 1 tickets created/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Finish approval" }));
    await vi.waitFor(() =>
      expect(
        fetch.mock.calls.some(
          ([r]) => r.method === "POST" && r.url.endsWith("/plan-change/decision"),
        ),
      ).toBe(true),
    );
  });
});

describe("PlanChangePage in the app (AI-1009)", () => {
  async function open() {
    const harness = renderApp("/");
    await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await harness.router.navigate({ href: "/p/ai/plan" });
    return harness;
  }

  it("GivenNoEdits_WhenOpened_ThenBoardIsNotHighlighted", async () => {
    await open();
    await screen.findByText("No edits to plan.");
    const main = screen.getAllByRole("navigation", { name: "Main" })[0]!;
    const selected = Array.from(main.querySelectorAll("a"))
      .filter((a) => a.className.includes("bg-selected"))
      .map((a) => a.textContent.trim());
    expect(selected).toEqual(["Product"]);
  });

  it("GivenNoEdits_WhenOpened_ThenEmptyStateLinksToProductAndArchitecture", async () => {
    await open();
    const empty = (await screen.findByText("No edits to plan.")).parentElement!;
    const product = within(empty).getByRole("link", { name: "Open the Product page" });
    expect(product.getAttribute("href")).toBe("/p/ai/product");
    const architecture = within(empty).getByRole("link", { name: "Architecture" });
    expect(architecture.getAttribute("href")).toBe("/p/ai/architecture");
  });
});
