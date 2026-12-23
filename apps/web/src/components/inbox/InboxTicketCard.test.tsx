import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Ticket } from "@andy/contracts";
import { inboxCards } from "@andy/domain";
import { InboxTicketCard } from "./InboxTicketCard";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => <a>{children as string}</a>,
}));
vi.mock("@tanstack/react-query", () => ({
  useIsMutating: () => 0,
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@/lib/queries", () => ({
  answerKey: (id: string) => ["answer", id],
  useAnswerQuestion: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/components/EpicBreakdown", () => ({ useWaitingBreakdowns: () => ({ shown: [] }) }));
vi.mock("@/components/NeedsYouWhy", () => ({ NeedsYouWhy: () => null }));
vi.mock("@/components/TicketKey", () => ({
  TicketKey: ({ ticketKey }: { ticketKey: string }) => <span>{ticketKey}</span>,
}));
vi.mock("@/components/Markdown", () => ({
  InlineMarkdown: ({ children }: { children: string }) => <>{children}</>,
}));

const title = "Manual update: Move the lint config";
const flagged = (id: string, projectId: string, key: string, reason: string) =>
  ({
    id,
    projectId,
    key,
    title,
    type: "chore",
    stage: "ready",
    rank: id,
    archived: false,
    needsAttention: true,
    needsYouReason: { kind: "task_failed", step: "build", reason, at: "x", runId: null },
  }) as unknown as Ticket;

describe("InboxTicketCard", () => {
  // AI-1058: one platform rollout row names each project's ticket and its cause.
  it("GivenARolloutRowOverTwoProjects_WhenRendered_ThenEachTicketAndCauseIsListed", () => {
    const [card] = inboxCards({
      questions: [],
      tickets: [
        flagged("a", "ai", "AI-7", "lint broke"),
        flagged("b", "ops", "OPS-3", "tests broke"),
      ],
    }).active;
    render(<InboxTicketCard card={card!} />);
    const list = screen.getByRole("region", { name: `${title}: projects` });
    expect(within(list).getByText("AI-7")).toBeTruthy();
    expect(within(list).getByText("OPS-3")).toBeTruthy();
    expect(within(list).getByText("The build task failed: tests broke")).toBeTruthy();
  });
});
