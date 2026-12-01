import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WhatsNext } from "./WhatsNext";

/** AI-445: the board's card lists the next actions, or says nothing needs Andy. */

const next = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@/lib/next-actions", () => ({ useNextActions: () => ({ data: next.data }) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to }: { children: unknown; to: string }) => (
    <a href={to}>{children as string}</a>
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
          kind: "break_down",
          title: "Draft tickets for MEDI-1: Sign in",
          detail: null,
          href: "/p/medi/t/MEDI-1",
          linkLabel: "Open MEDI-1",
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
      ["Open MEDI-1", "/p/medi/t/MEDI-1"],
    ]);
  });

  it("GivenNoActions_WhenRendered_ThenItSaysNothingNeedsYou", () => {
    next.data = { projectId: "medi", actions: [] };
    render(<WhatsNext projectId="medi" />);
    expect(screen.getByRole("region", { name: "What's next" }).textContent).toBe(
      "What's next: nothing needs you.",
    );
  });

  it("GivenNoAnswerYet_WhenRendered_ThenNothing", () => {
    next.data = undefined;
    render(<WhatsNext projectId="medi" />);
    expect(screen.queryByRole("region", { name: "What's next" })).toBeNull();
  });
});
