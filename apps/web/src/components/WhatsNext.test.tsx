import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WhatsNext } from "./WhatsNext";

/** AI-445: the board's card lists the next actions, or says nothing needs Andy. */

const next = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@/lib/next-actions", () => ({ useNextActions: () => ({ data: next.data }) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    search,
  }: {
    children: unknown;
    to: string;
    search?: Record<string, string>;
  }) => (
    <a href={search ? `${to}?${new URLSearchParams(search).toString()}` : to}>
      {children as string}
    </a>
  ),
}));

afterEach(cleanup);

describe("WhatsNext", () => {
  it("GivenActions_WhenRendered_ThenEachHasItsLinkAndTheFirstIsPrimary", () => {
    next.data = {
      projectId: "medi",
      actions: [
        {
          kind: "setup",
          title: "Setup step 11 of 12: Prove one refine",
          detail: "2 steps left",
          href: "/p/medi/setup",
          linkLabel: "Open setup",
        },
        {
          kind: "approve_milestones",
          title: "Approve a milestone on the roadmap",
          detail: null,
          href: "/p/medi/roadmap",
          linkLabel: "Open the roadmap",
        },
      ],
    };
    render(<WhatsNext projectId="medi" />);
    const card = screen.getByRole("region", { name: "What's next" });
    expect(within(card).getByText("Setup step 11 of 12: Prove one refine")).toBeTruthy();
    expect(within(card).getByText(/2 steps left/)).toBeTruthy();
    const links = within(card).getAllByRole("link");
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["Open setup", "/p/medi/setup"],
      ["Open the roadmap", "/p/medi/roadmap"],
    ]);
  });

  it("GivenInboxItemsAmongTheActions_WhenRendered_ThenOnlyStepsOutsideTheInboxShow", () => {
    const action = (kind: string) => ({
      kind,
      title: kind,
      detail: null,
      href: "/p/medi",
      linkLabel: `Open ${kind}`,
    });
    next.data = {
      projectId: "medi",
      actions: [action("needs_you"), action("break_down"), action("blocked")],
    };
    render(<WhatsNext projectId="medi" />);
    const links = within(screen.getByRole("region", { name: "What's next" })).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(["Open blocked"]);
  });

  it("GivenBlockedTickets_WhenRendered_ThenItsButtonOpensTheBoardsBlockedView", () => {
    next.data = {
      projectId: "ai",
      actions: [
        {
          kind: "blocked",
          title: "29 tickets are blocked by another ticket",
          detail: null,
          href: "/p/ai?view=blocked",
          linkLabel: "Open Blocked",
        },
      ],
    };
    render(<WhatsNext projectId="ai" />);
    const link = screen.getByRole("link", { name: "Open Blocked" });
    expect(link.getAttribute("href")).toBe("/p/ai?view=blocked");
  });

  it("GivenMainIsRed_WhenRendered_ThenItsChecksOpenOnTheCodeHostInANewTab", () => {
    next.data = {
      projectId: "ai",
      actions: [
        {
          kind: "main_red",
          title: "Merges held: the default branch of o/r is red",
          detail: "failing: check; 1 PR waits to merge once it is green",
          href: "https://github.com/o/r/commit/abc1234",
          linkLabel: "Open its checks",
        },
      ],
    };
    render(<WhatsNext projectId="ai" />);
    const link = screen.getByRole("link", { name: "Open its checks" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/commit/abc1234");
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("GivenTwoActions_WhenTheMoreButtonIsPressed_ThenThePhoneShowsTheRest", () => {
    const action = (kind: string) => ({
      kind,
      title: kind,
      detail: null,
      href: "/p/medi",
      linkLabel: "Open",
    });
    next.data = { projectId: "medi", actions: [action("setup"), action("blocked")] };
    render(<WhatsNext projectId="medi" />);
    const second = () => screen.getByText("blocked").closest("li")!;
    expect(second().className).toContain("max-sm:hidden");
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more next actions" }));
    expect(second().className).not.toContain("max-sm:hidden");
    expect(screen.getByRole("button", { name: "Show fewer next actions" })).toBeTruthy();
  });

  it("GivenOnlyInboxItems_WhenRendered_ThenItSaysNothingIsOutsideTheInbox", () => {
    next.data = {
      projectId: "medi",
      actions: [
        { kind: "needs_you", title: "x", detail: null, href: "/p/medi/inbox", linkLabel: "Open" },
      ],
    };
    render(<WhatsNext projectId="medi" />);
    expect(screen.getByRole("region", { name: "What's next" }).textContent).toBe(
      "What's next: nothing outside the inbox.",
    );
  });

  it("GivenNoAnswerYet_WhenRendered_ThenNothing", () => {
    next.data = undefined;
    render(<WhatsNext projectId="medi" />);
    expect(screen.queryByRole("region", { name: "What's next" })).toBeNull();
  });
});
