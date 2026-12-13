import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MilestoneInterviewDraft, MilestoneInterviewView } from "@andy/contracts";
import { ApiContext, createApi } from "@/lib/api";
import { useAnswerMilestoneInterview, withAnswer } from "@/lib/milestone-interview-queries";

/** AI-863: answers show at once, save one at a time, and a due redraft starts after the last. */

const question = (q: string, required: boolean) => ({
  question: q,
  context: "Why it matters.",
  required,
  options: [
    { label: "A", consequence: "Does A." },
    { label: "B", consequence: "Does B." },
  ],
  recommendation: { answer: "A", reason: "Simpler." },
});

const draft = {
  runId: "r1",
  draftedAt: "2026-12-13T12:00:00.000Z",
  answers: [],
  settled: [],
  proposal: {
    spec: "",
    summary: "",
    epics: [],
    questions: [question("Which day?", true), question("Which time?", false)],
  },
} as unknown as MilestoneInterviewDraft;

const view = { status: { on: true }, chat: null, draft, busyWith: null, accepting: null };
const viewKey = ["milestone-interview", "web", "m1"];

function setup(
  due: (body: { question: number }) => boolean,
  fail: (body: { question: number }) => boolean = () => false,
) {
  const bodies: { question: number; answer: string; redraft?: boolean }[] = [];
  const release: (() => void)[] = [];
  const fetch = async (request: Request) => {
    const body = (await request.json()) as (typeof bodies)[number];
    bodies.push(body);
    await new Promise<void>((resolve) => release.push(resolve));
    if (fail(body)) return Response.json({ error: "the interview changed" }, { status: 409 });
    const answered = withAnswer(draft, body.question, body.answer);
    return Response.json({ draft: answered, redraft: null, due: due(body) });
  };
  const api = createApi({ baseUrl: "http://api.test", getToken: async () => null, fetch });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } });
  client.setQueryData(viewKey, view);
  const onDue = vi.fn();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
    </QueryClientProvider>
  );
  const hook = renderHook(() => useAnswerMilestoneInterview("web", "m1", onDue), { wrapper });
  const shown = () =>
    client.getQueryData<MilestoneInterviewView>(viewKey)?.draft?.answers.map((a) => a.answer);
  return { hook, bodies, release, onDue, shown };
}

describe("useAnswerMilestoneInterview", () => {
  it("GivenTwoQuickPicks_ThenBothShowAtOnce_AndSaveOneAtATimeWithNoRedraftOnTheServer", async () => {
    const s = setup(() => false);
    act(() => {
      s.hook.result.current.mutate({ runId: "r1", question: 0, answer: "A" });
      s.hook.result.current.mutate({ runId: "r1", question: 1, answer: "B" });
    });
    await waitFor(() => expect(s.shown()).toEqual(["A", "B"]));
    await waitFor(() => expect(s.bodies).toHaveLength(1));
    expect(s.hook.result.current.saving).toBe(2);
    expect(s.bodies[0]).toMatchObject({ question: 0, answer: "A", redraft: false });
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.bodies).toHaveLength(2));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.hook.result.current.saving).toBe(0));
    expect(s.onDue).not.toHaveBeenCalled();
  });

  it("GivenTheFirstOfTwoSavesIsDue_ThenTheRedraftStartsOnceAfterTheLast", async () => {
    const s = setup((body) => body.question === 0);
    act(() => {
      s.hook.result.current.mutate({ runId: "r1", question: 0, answer: "A" });
      s.hook.result.current.mutate({ runId: "r1", question: 1, answer: "B" });
    });
    await waitFor(() => expect(s.bodies).toHaveLength(1));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.bodies).toHaveLength(2));
    expect(s.onDue).not.toHaveBeenCalled();
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.onDue).toHaveBeenCalledTimes(1));
  });

  it("GivenTheFirstSaveFails_ThenTheQueuedPickStaysShown_UntilTheLastSaveEnds", async () => {
    const s = setup(
      () => false,
      (body) => body.question === 0,
    );
    act(() => {
      s.hook.result.current.mutate({ runId: "r1", question: 0, answer: "A" });
      s.hook.result.current.mutate({ runId: "r1", question: 1, answer: "B" });
    });
    await waitFor(() => expect(s.bodies).toHaveLength(1));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.bodies).toHaveLength(2));
    // No read mid-queue: the view still shows both picks while B saves.
    expect(s.shown()).toEqual(["A", "B"]);
    expect(s.hook.result.current.saveError).toBeTruthy();
    // A pick made after the failure, in the same batch, keeps the error shown.
    act(() => s.hook.result.current.mutate({ runId: "r1", question: 1, answer: "A" }));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.bodies).toHaveLength(3));
    expect(s.hook.result.current.saveError).toBeTruthy();
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.hook.result.current.saving).toBe(0));
    expect(s.hook.result.current.saveError).toBeTruthy();
  });

  it("GivenAFailedSaveInABatchThatMadeARedraftDue_ThenNoRedraftStarts", async () => {
    const s = setup(
      (body) => body.question === 1,
      (body) => body.question === 0,
    );
    act(() => {
      s.hook.result.current.mutate({ runId: "r1", question: 0, answer: "A" });
      s.hook.result.current.mutate({ runId: "r1", question: 1, answer: "B" });
    });
    await waitFor(() => expect(s.bodies).toHaveLength(1));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.bodies).toHaveLength(2));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.hook.result.current.saving).toBe(0));
    expect(s.onDue).not.toHaveBeenCalled();
    // The next batch starts clean.
    act(() => s.hook.result.current.mutate({ runId: "r1", question: 1, answer: "A" }));
    await waitFor(() => expect(s.hook.result.current.saveError).toBeNull());
    await waitFor(() => expect(s.bodies).toHaveLength(3));
    act(() => s.release.shift()!());
    await waitFor(() => expect(s.onDue).toHaveBeenCalledTimes(1));
  });

  it("GivenAnAnswer_ThenWithAnswerReplacesThatQuestionsAnswerOnly", () => {
    const once = withAnswer(draft, 1, "A");
    const twice = withAnswer(once, 1, "B");
    expect(twice.answers.map((a) => [a.question, a.answer, a.answeredVia])).toEqual([
      ["Which time?", "B", "ui"],
    ]);
    expect(withAnswer(draft, 9, "A")).toBe(draft);
  });
});
