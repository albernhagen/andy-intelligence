import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DoAllPreview, DoAllRun } from "@andy/contracts";
import { DoAllDialog } from "./DoAllDialog";

/** AI-925: Do all lists its rows first, runs only the acting ones, then shows each result. */

const preview: DoAllPreview = {
  cluster: "not_ready",
  label: "Refine again",
  rows: [
    {
      projectId: "ai",
      subject: { type: "ticket", id: "t1", title: "AI-1: First" },
      act: true,
      why: null,
      text: "Refined it again.",
    },
    {
      projectId: "ai",
      subject: { type: "ticket", id: "t2", title: "AI-2: Second" },
      act: false,
      why: "held_questions",
      text: "Its held questions wait for you.",
    },
  ],
  more: 3,
};
const ran: DoAllRun = {
  cluster: "not_ready",
  results: [
    {
      projectId: "ai",
      subject: { type: "ticket", id: "t1", title: "AI-1: First" },
      outcome: "done",
      text: "Refined it again.",
      actionId: "act1",
    },
  ],
};

const state = vi.hoisted(() => ({
  preview: null as DoAllPreview | null,
  run: {
    mutate: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    isSuccess: false,
    error: null as Error | null,
    data: undefined as { results: unknown[] } | undefined,
  },
  undo: { mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => <a href="#">{children as string}</a>,
}));
vi.mock("@/lib/queries", () => ({
  useDoAllPreview: () => ({
    data: state.preview ?? preview,
    isPending: false,
    error: null,
    refetch: vi.fn(),
  }),
  useDoAllRun: () => state.run,
  useUndoDoAll: () => state.undo,
}));

describe("DoAllDialog", () => {
  beforeEach(() => {
    state.preview = null;
    state.run.data = undefined;
    state.run.isPending = false;
    state.run.error = null;
    state.run.mutate.mockClear();
    state.undo.mutate.mockClear();
  });

  it("GivenThePreview_WhenOpened_ThenEveryRowShowsWhatHappensAndNothingRunsYet", () => {
    render(<DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />);
    const list = screen.getByRole("list", { name: "Rows Do all covers" });
    expect(list.textContent).toContain("Refine again");
    expect(list.textContent).toContain("Left for you");
    expect(list.textContent).toContain("Its held questions wait for you.");
    expect(screen.getByText(/3 more in this group/)).toBeTruthy();
    expect(state.run.mutate).not.toHaveBeenCalled();
  });

  it("GivenConfirm_WhenClicked_ThenOnlyTheActingRowsRun", () => {
    render(<DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Refine again: 1" }));
    expect(state.run.mutate).toHaveBeenCalledWith({
      cluster: "not_ready",
      projectId: "ai",
      ids: ["t1"],
    });
  });

  // AI-1128: the run button is the shared action button, so its pending label and error show.
  it("GivenTheRunInFlightThenFailed_WhenShown_ThenTheButtonSaysRunningThenTheError", () => {
    const { rerender } = render(
      <DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refine again: 1" }));
    state.run.isPending = true;
    rerender(<DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Running…" })).toHaveProperty("disabled", true);
    state.run.isPending = false;
    state.run.error = new Error("Do all refused: quota is low");
    rerender(<DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />);
    expect(screen.getByText(/quota is low/)).toBeTruthy();
  });

  it("GivenResults_WhenShown_ThenEachRowHasItsOutcomeAndUndoTakesItsAction", () => {
    state.run.data = ran;
    render(<DoAllDialog cluster="not_ready" projectId={null} onClose={vi.fn()} />);
    const list = screen.getByRole("list", { name: "Do all results" });
    expect(list.textContent).toContain("Done");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(state.undo.mutate).toHaveBeenCalledWith(
      { projectId: "ai", actionId: "act1" },
      expect.anything(),
    );
  });

  // AI-1053: Apply recommended on questions answers each as Andy's own answer, with Undo.
  it("GivenTheQuestionsGroup_WhenOpened_ThenItSaysItAnswersEachAsYourAnswer", () => {
    render(<DoAllDialog cluster="questions" projectId="ai" onClose={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Apply recommended" })).toBeTruthy();
    expect(screen.getByText(/recommended option, as your answer/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Apply recommended: 1" })).toBeTruthy();
  });

  // AI-1222: Andy unticks a row before it runs; only the ticked rows run.
  it("GivenARowUnticked_WhenConfirmed_ThenItDoesNotRun", () => {
    const first = preview.rows[0]!;
    state.preview = {
      ...preview,
      rows: [first, { ...first, subject: { ...first.subject, id: "t3", title: "AI-3: Third" } }],
    };
    render(<DoAllDialog cluster="not_ready" projectId="ai" onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Run on AI-1: First" }));
    fireEvent.click(screen.getByRole("button", { name: "Refine again: 1" }));
    expect(state.run.mutate).toHaveBeenCalledWith({
      cluster: "not_ready",
      projectId: "ai",
      ids: ["t3"],
    });
  });

  // AI-1222: a section's rows each say their own group's action and run with their group.
  it("GivenASection_WhenConfirmed_ThenEachRowRunsWithItsGroupAndPin", () => {
    const sectionPreview: DoAllPreview = {
      cluster: null,
      section: "decide",
      label: "Take recommended actions",
      rows: [
        {
          projectId: "ai",
          subject: { type: "question", id: "q1", title: "AI-1: Which?" },
          act: true,
          why: null,
          text: 'Answer: "a".',
          pin: "qpin",
          cluster: "questions",
        },
        { ...preview.rows[0]!, cluster: "not_ready" },
        { ...preview.rows[1]!, subject: { type: "ticket", id: "t9", title: "AI-9: Step" } },
      ],
      more: 0,
    };
    state.preview = sectionPreview;
    render(<DoAllDialog section="decide" projectId={null} onClose={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Take recommended actions" })).toBeTruthy();
    const list = screen.getByRole("list", { name: "Rows Do all covers" });
    expect(list.textContent).toContain("Answer");
    expect(list.textContent).toContain("Refine again");
    expect(list.textContent).toContain("Left for you");
    fireEvent.click(screen.getByRole("button", { name: "Take recommended actions: 2" }));
    expect(state.run.mutate).toHaveBeenCalledWith({
      section: "decide",
      projectId: null,
      ids: ["q1", "t1"],
      pins: { q1: "qpin" },
      clusters: { q1: "questions", t1: "not_ready" },
    });
  });

  // AI-1223: the whole inbox's rows under their section's heading, each untickable.
  it("GivenTheWholeInbox_WhenOpened_ThenRowsAreGroupedBySectionAndOnlyTickedOnesRun", () => {
    state.preview = {
      cluster: null,
      inbox: true,
      label: "Take recommended actions",
      rows: [
        {
          projectId: "ai",
          subject: { type: "ticket", id: "AI-5", title: "AI-5: Ship it" },
          act: true,
          why: null,
          text: "Merge its PR.",
          pin: "sha5",
          cluster: "merge",
          section: "merge",
        },
        { ...preview.rows[0]!, cluster: "not_ready", section: "decide" },
        {
          ...preview.rows[0]!,
          subject: { type: "ticket", id: "t7", title: "AI-7: Done" },
          cluster: "to_done",
          section: "act",
        },
      ],
      more: 4,
    };
    render(<DoAllDialog inbox projectId={null} onClose={vi.fn()} />);
    expect(
      screen.getByRole("heading", { name: "Take recommended actions on the whole inbox" }),
    ).toBeTruthy();
    expect(screen.getByRole("region", { name: "To merge" }).textContent).toContain("AI-5");
    expect(screen.getByRole("region", { name: "Answer and approve" }).textContent).toContain(
      "AI-1",
    );
    expect(screen.getByRole("region", { name: "Check and move" }).textContent).toContain("AI-7");
    expect(screen.getByText("4 more in this inbox wait for the next run.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Run on AI-7: Done" }));
    fireEvent.click(screen.getByRole("button", { name: "Take recommended actions: 2" }));
    expect(state.run.mutate).toHaveBeenCalledWith({
      inbox: true,
      projectId: null,
      ids: ["AI-5", "t1"],
      pins: { "AI-5": "sha5" },
      clusters: { "AI-5": "merge", t1: "not_ready" },
    });
  });

  it("GivenTheRunInFlight_WhenShown_ThenItSaysAndyCanCloseIt", () => {
    state.run.isPending = true;
    render(<DoAllDialog section="act" projectId="ai" onClose={vi.fn()} />);
    expect(screen.getByText(/You can close this and keep working/)).toBeTruthy();
  });
});
