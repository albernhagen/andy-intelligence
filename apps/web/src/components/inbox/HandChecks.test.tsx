import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Ticket } from "@andy/contracts";
import { handChecksOf } from "@andy/domain";

const move = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ticket-queries", () => ({
  useMoveTicket: ({ ticketId }: { ticketId: string }) => ({
    mutate: (to: unknown) => move(ticketId, to),
    isPending: false,
    isSuccess: false,
    error: null,
    data: undefined,
  }),
}));
vi.mock("@/lib/queries", () => ({
  useProjects: () => ({ data: [{ id: "ai", deployKind: "none" }] }),
}));
vi.mock("@/components/TicketKey", () => ({
  TicketKey: ({ ticketKey }: { ticketKey: string }) => <span>{ticketKey}</span>,
}));
vi.mock("@/components/Markdown", () => ({
  Markdown: ({ children }: { children: string }) => <p>{children}</p>,
}));
vi.mock("@/components/NeedsYouWhy", () => ({
  doneMove: (t: Ticket, deploys: boolean) => ({ to: "done", force: true, of: t.id, deploys }),
}));

const { HandChecks } = await import("./HandChecks");

const ticket = (n: number) =>
  ({
    id: `t${n}`,
    projectId: "ai",
    key: `AI-${n}`,
    title: `Step ${n}`,
    stage: "backlog",
    type: "chore",
    needsAttention: true,
    needsYouReason: { kind: "system", cause: "todo", note: `Open page ${n}`, at: "2026-12-31" },
  }) as unknown as Ticket;

describe("HandChecks (AI-1511)", () => {
  beforeEach(() => move.mockClear());

  it("GivenTwoHandChecks_WhenRendered_ThenEachStepShowsItsTicketItsTextAndMoveToDone", () => {
    render(<HandChecks handChecks={handChecksOf([ticket(1), ticket(2)])} projectName="Ops" />);
    expect(screen.getByRole("article", { name: "Ops: 2 things to try" })).toBeTruthy();
    const items = within(screen.getByRole("list", { name: "Things to try" })).getAllByRole(
      "listitem",
    );
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText("AI-1")).toBeTruthy();
    expect(within(items[0]!).getByText("Open page 1")).toBeTruthy();
    expect(within(items[1]!).getByRole("button", { name: "Move to Done: AI-2" })).toBeTruthy();
  });

  it("GivenTwoHandChecks_WhenOneIsMovedToDone_ThenOnlyThatTicketMoves", () => {
    render(<HandChecks handChecks={handChecksOf([ticket(1), ticket(2)])} projectName="Ops" />);
    fireEvent.click(screen.getByRole("button", { name: "Move to Done: AI-2" }));
    expect(move).toHaveBeenCalledTimes(1);
    expect(move).toHaveBeenCalledWith("t2", { to: "done", force: true, of: "t2", deploys: false });
  });
});
