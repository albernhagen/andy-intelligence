import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type * as Queries from "@/lib/queries";
import type { DraftQuestion, RefineChatGap, SystemReviewAlert, Workflow } from "@andy/contracts";
import { ProjectKeysProvider } from "@/components/TicketKey";
import { WorkflowStrip } from "@/components/WorkflowStrip";
import { ReviewAlertDetail } from "@/components/inbox/ReviewAlerts";
import { DoAllDialog } from "@/components/inbox/DoAllDialog";
import { Gap } from "@/components/RefineChat";
import { TicketNode } from "@/components/roadmap/PlanTree";
import { Question } from "@/pages/PlanChangePage";

/**
 * AI-1037: ticket keys in question, recommendation and Needs-you text are ticket links (with the
 * hover card, AI-956) on every surface that shows that text, not plain strings.
 */

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    params,
    ...rest
  }: {
    children: ReactNode;
    params?: { projectId?: string; ticketRef?: string };
    "data-ticket-key"?: string;
  }) => (
    <a
      href={params?.ticketRef ? `/p/${params.projectId}/t/${params.ticketRef}` : "#"}
      data-ticket-key={rest["data-ticket-key"]}
    >
      {children}
    </a>
  ),
  useParams: () => ({}),
}));
vi.mock("@/lib/queries", async (original) => ({
  ...(await original<typeof Queries>()),
  useProjects: () => ({ data: [{ id: "ai", key: "AI" }] }),
  useRunSystemReview: () => ({ mutate: vi.fn(), isPending: false, error: null, data: undefined }),
  useStartRun: () => ({ mutate: vi.fn(), isPending: false, error: null, data: undefined }),
  useSetMilestoneStatus: () => ({ mutate: vi.fn(), isPending: false, error: null }),
  useDoAllPreview: () => ({
    data: {
      cluster: "not_ready",
      label: "Refine again",
      rows: [
        {
          projectId: "ai",
          subject: { type: "ticket", id: "t1", title: "AI-1: First" },
          act: false,
          why: "held_questions",
          text: "Waits for AI-7 (the patch-to-PR path).",
        },
      ],
      more: 0,
    },
    isPending: false,
    error: null,
    refetch: vi.fn(),
  }),
  useDoAllRun: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
  useUndoDoAll: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null }),
}));

const KEY_TEXT = "Leave the patch-to-PR path to AI-7 (open the PR from the agent's patch)";

function show(ui: ReactNode) {
  return render(<ProjectKeysProvider>{ui}</ProjectKeysProvider>);
}

function expectKeyLink(container: HTMLElement) {
  const link = within(container).getByRole("link", { name: "AI-7" });
  expect(link.getAttribute("href")).toBe("/p/ai/t/AI-7");
}

describe("ticket keys in agent-written text (AI-1037)", () => {
  it("GivenAWorkflowHeadlineAndNextLine_WhenShown_ThenTheirKeysLink", () => {
    const workflow = {
      steps: [{ key: "refine", label: "Refine", state: "current" }],
      current: "refine",
      actor: "andy",
      headline: `Held: ${KEY_TEXT}`,
      action: null,
      next: "Then AI-8 (the build) starts.",
      running: null,
      questions: null,
    } as unknown as Workflow;
    const { container } = show(<WorkflowStrip workflow={workflow} />);
    expectKeyLink(container);
    expect(within(container).getByRole("link", { name: "AI-8" })).toBeTruthy();
  });

  it("GivenAReviewAlert_WhenShown_ThenKeysLinkAndTheReasonKeepsItsLineBreaks", () => {
    const alert = {
      id: "review:ai:security:failed",
      projectId: "ai",
      projectKey: "AI",
      type: "security",
      kind: "failed",
      headline: "Security review failed",
      reason: `First line.\n${KEY_TEXT}`,
      nextStep: "Fix AI-7 first.",
      href: "/p/ai/reviews",
      runNow: false,
      start: null,
      failedRunId: null,
      since: null,
    } as unknown as SystemReviewAlert;
    const { container } = show(<ReviewAlertDetail alert={alert} />);
    expect(within(container).getAllByRole("link", { name: "AI-7" })).toHaveLength(2);
    // `Markdown breaks` keeps single line breaks, as the old pre-line paragraph did.
    const reason = within(container)
      .getByText(/First line\./)
      .closest("div");
    expect(reason?.className).toContain("[&_p]:whitespace-pre-line");
  });

  it("GivenADoAllRow_WhenPreviewed_ThenItsKeyLinks", () => {
    show(<DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />);
    const list = screen.getByRole("list", { name: "Rows Do all covers" });
    expect(within(list).getByRole("link", { name: "AI-7" })).toBeTruthy();
  });

  it("GivenARefineChatGap_WhenShown_ThenOptionsAndTheRecommendationLink", () => {
    const gap = {
      question: "Who builds the patch-to-PR path?",
      context: "Context.",
      options: [{ label: "Leave it to AI-7 (patch-to-PR)", consequence: "Waits for AI-7." }],
      recommendation: { answer: KEY_TEXT, reason: "Smaller." },
    } as unknown as RefineChatGap;
    const { container } = show(<Gap index={0} gap={gap} value="" onChange={vi.fn()} />);
    expect(within(container).getAllByRole("link", { name: "AI-7" })).toHaveLength(3);
  });

  it("GivenAPlanChangeQuestion_WhenShown_ThenItsKeyLinks", () => {
    const question = {
      question: `Should ${KEY_TEXT}?`,
      required: true,
      options: [{ label: "Yes", consequence: "Smaller." }],
      recommendation: { answer: "Yes", reason: "Smaller." },
    } as unknown as DraftQuestion;
    const { container } = show(
      <ul>
        <Question
          question={question}
          answer={null}
          index={0}
          save={{
            mutate: vi.fn(),
            isPending: false,
            isSuccess: false,
            error: null,
            data: undefined,
          }}
        />
      </ul>,
    );
    expectKeyLink(container);
  });

  it("GivenAPlanTreeTicketHeadline_WhenShown_ThenItsKeyLinks", () => {
    const ticket = {
      key: "AI-1",
      title: "First",
      step: { label: "Refine" },
      actor: "andy",
      headline: `Held: ${KEY_TEXT}`,
      needsYou: false,
    } as never;
    const { container } = show(
      <ul>
        <TicketNode ticket={ticket} projectId="ai" nested={false} />
      </ul>,
    );
    expectKeyLink(container);
  });
});
