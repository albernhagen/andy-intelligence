import { useCallback, useEffect, useRef, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MilestoneInterviewStreamEvent,
  milestoneInterviewQuestions,
  type MilestoneInterviewDraft,
  type MilestoneInterviewTurnResult,
  type MilestoneInterviewView,
} from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { kickAutoPlan } from "@/lib/auto-plan-kick";
import { readSse } from "@/lib/brief-chat";
import { useLivePoll } from "@/lib/live";

/** The milestone interview's reads and writes (AI-434, ADR-0181). */

const PATH = "/api/projects/{projectId}/milestones/{milestoneId}/interview";
const key = (projectId: string, milestoneId: string) => [
  "milestone-interview",
  projectId,
  milestoneId,
];

/** The milestone's interview, its proposal, and whether chat is on. Polls while an accept runs. */
export function useMilestoneInterview(projectId: string, milestoneId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: key(projectId, milestoneId),
    refetchInterval: (q) => (q.state.data?.accepting?.running ? 3_000 : false),
    queryFn: async () =>
      unwrap(await api.GET(PATH, { params: { path: { projectId, milestoneId } } })),
  });
  // AI-893: an accept finishing in the background ends here, when the poll sees it go: show the
  // new epics, and let auto-plan draft the next milestone now the interview is gone (AI-546).
  const accepting = !!query.data?.accepting;
  const wasAccepting = useRef(accepting);
  useEffect(() => {
    if (wasAccepting.current && !accepting) {
      void queryClient.invalidateQueries();
      kickAutoPlan(api, queryClient, projectId);
    }
    wasAccepting.current = accepting;
  }, [accepting, api, queryClient, projectId]);
  return query;
}

/** Sends one message to the interview and streams Claude's reply. */
export function useSendMilestoneInterview(projectId: string, milestoneId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<{ message: string; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<MilestoneInterviewTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<MilestoneInterviewTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "" });
      const ended: { result: MilestoneInterviewTurnResult | null } = { result: null };
      try {
        const res = await api.POST(PATH, {
          params: { path: { projectId, milestoneId } },
          body: { message },
          parseAs: "stream",
        });
        if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
        await readSse<MilestoneInterviewStreamEvent>(
          res.data as ReadableStream<Uint8Array>,
          (event) => {
            if (event.type === "text") {
              setStreaming((s) => s && { ...s, text: s.text + event.text });
            } else if (event.type === "result") {
              ended.result = event.result;
            } else {
              throw new Error(event.error);
            }
          },
          MilestoneInterviewStreamEvent,
        );
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<MilestoneInterviewView>(key(projectId, milestoneId), (view) =>
            view ? { ...view, chat: done.chat, draft: done.draft } : view,
          );
        }
        void queryClient.invalidateQueries({ queryKey: key(projectId, milestoneId) });
        // The roadmap's next step follows the interview (AI-453).
        void queryClient.invalidateQueries({ queryKey: ["roadmap"] });
        return done;
      } catch (err) {
        setError(err);
        return null;
      } finally {
        setStreaming(null);
      }
    },
    [api, projectId, milestoneId, queryClient],
  );

  return { send, streaming, error, result, sending: streaming !== null };
}

/** Starts the interview over: the conversation and its proposal go. */
export function useClearMilestoneInterview(projectId: string, milestoneId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await api.DELETE(PATH, { params: { path: { projectId, milestoneId } } });
      if (!res.response.ok) unwrap({ ...res, data: undefined });
    },
    // Every milestone's view: another one's `busyWith` clears too.
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["roadmap"] });
      return queryClient.invalidateQueries({ queryKey: ["milestone-interview", projectId] });
    },
  });
}

/**
 * Accepts the proposal (AI-452): its epics and stories are created on the milestone and the
 * interview goes. AI-893: the server usually answers at once (`queued`) and creates them in the
 * background; the view then polls its `accepting` progress. Everything is read again after.
 */
export function useAcceptMilestoneInterview(projectId: string, milestoneId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(await api.POST(`${PATH}/accept`, { params: { path: { projectId, milestoneId } } })),
    // Also after a failure: an accept that stopped part way created some tickets.
    onSettled: () => queryClient.invalidateQueries(),
    // AI-546: the interview's gone, so another milestone's epics may now be drafted. A queued
    // accept (AI-893) still holds it: the view kicks auto-plan when it sees the accept finish.
    onSuccess: (result) => {
      if (!result.queued) kickAutoPlan(api, queryClient, projectId);
    },
  });
}

/** The key every answer save of one interview shares: they run one at a time, in order. */
const answersKey = (projectId: string, milestoneId: string) => [
  "milestone-interview-answer",
  projectId,
  milestoneId,
];

/**
 * Answers one of the draft's questions (AI-485). AI-863: the answer shows at once (the view is
 * updated before the save) and saves in the background, one save at a time in the order given, so
 * Andy can keep picking. The server never redrafts here (`redraft: false`): once an answer comes
 * back `due`, `onDue` runs after the last queued save, so the page starts the redraft as a streamed
 * interview turn with every answer stored. After the last queued save, the view is read again, so
 * a failed save's pick goes then (not sooner: a read mid-queue would drop the picks still queued).
 */
export function useAnswerMilestoneInterview(
  projectId: string,
  milestoneId: string,
  onDue?: () => void,
) {
  const api = useApi();
  const queryClient = useQueryClient();
  const mutationKey = answersKey(projectId, milestoneId);
  // Per-call callbacks fire only for the latest call, so the hook tracks `due` itself.
  const due = useRef(false);
  const latestOnDue = useRef(onDue);
  latestOnDue.current = onDue;
  // The mutation's own `error` is the latest call's only: a failed save with another queued
  // behind it would go unshown. Kept for the whole batch of queued saves, until a pick starts a
  // new one. A batch with a failed save starts no redraft: the view is read again instead.
  const [saveError, setSaveError] = useState<unknown>(null);
  const failed = useRef(false);
  const mutation = useMutation({
    mutationKey,
    scope: { id: mutationKey.join("/") },
    mutationFn: async (body: { runId: string; question: number; answer: string }) =>
      unwrap(
        await api.POST(`${PATH}/answers`, {
          params: { path: { projectId, milestoneId } },
          body: { ...body, redraft: false },
        }),
      ),
    onMutate: async (body) => {
      // Only this save is counted: a new batch.
      if (queryClient.isMutating({ mutationKey }) <= 1) {
        setSaveError(null);
        failed.current = false;
      }
      // A read already under way would bring back the draft without this answer.
      await queryClient.cancelQueries({ queryKey: key(projectId, milestoneId) });
      queryClient.setQueryData<MilestoneInterviewView>(key(projectId, milestoneId), (view) =>
        view?.draft && view.draft.runId === body.runId
          ? { ...view, draft: withAnswer(view.draft, body.question, body.answer) }
          : view,
      );
    },
    onSuccess: (result) => {
      if (result.due) due.current = true;
    },
    onError: (err) => {
      failed.current = true;
      setSaveError(err);
    },
    onSettled: () => {
      // This save is still counted: act only once the last queued one is done.
      if (queryClient.isMutating({ mutationKey }) > 1) return;
      void queryClient.invalidateQueries({ queryKey: ["milestone-interviews-waiting"] });
      if (due.current && !failed.current) {
        // The redraft turn reads the view and the roadmap again when it ends.
        due.current = false;
        latestOnDue.current?.();
        return;
      }
      due.current = false;
      void queryClient.invalidateQueries({ queryKey: key(projectId, milestoneId) });
      void queryClient.invalidateQueries({ queryKey: ["roadmap"] });
    },
  });
  /** Answers saving now, this one included. */
  const saving = useIsMutating({ mutationKey });
  return { ...mutation, saving, saveError };
}

/** The draft as it reads once `answer` is stored for the question at `index` (AI-863). */
export function withAnswer(
  draft: MilestoneInterviewDraft,
  index: number,
  answer: string,
): MilestoneInterviewDraft {
  const question = milestoneInterviewQuestions(draft)[index]?.question;
  if (question === undefined) return draft;
  return {
    ...draft,
    answers: [
      ...draft.answers.filter((a) => a.question !== question),
      { question, answer, answeredAt: new Date().toISOString(), answeredVia: "ui" },
    ],
  };
}

/** Milestone interviews whose drafts ask questions (AI-485), every project's or one project's. */
export function useWaitingInterviews(projectId?: string) {
  const api = useApi();
  const waiting = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["milestone-interviews-waiting"],
    queryFn: async () => unwrap(await api.GET("/api/milestone-interviews/waiting")),
  });
  const shown = (waiting.data ?? []).filter((w) => !projectId || w.projectId === projectId);
  return { shown, error: waiting.error, refetch: waiting.refetch };
}
