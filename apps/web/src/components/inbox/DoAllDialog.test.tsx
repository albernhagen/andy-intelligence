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
  useDoAllPreview: () => ({ data: preview, isPending: false, error: null, refetch: vi.fn() }),
  useDoAllRun: () => state.run,
  useUndoDoAll: () => state.undo,
}));

describe("DoAllDialog", () => {
  beforeEach(() => {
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
});
