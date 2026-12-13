import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MilestoneInterviewStreamEvent,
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
  return useQuery({
    queryKey: key(projectId, milestoneId),
    refetchInterval: (q) => (q.state.data?.accepting?.running ? 3_000 : false),
    queryFn: async () =>
      unwrap(await api.GET(PATH, { params: { path: { projectId, milestoneId } } })),
  });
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
    // AI-546: the interview's gone, so another milestone's epics may now be drafted.
    onSuccess: () => kickAutoPlan(api, queryClient, projectId),
  });
}

/**
 * Answers one of the draft's questions (AI-485). The last required answer runs Claude's redraft
 * before it returns (10-90 seconds); the view takes the draft it hands back.
 */
export function useAnswerMilestoneInterview(projectId: string, milestoneId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: { runId: string; question: number; answer: string }) =>
      unwrap(
        await api.POST(`${PATH}/answers`, { params: { path: { projectId, milestoneId } }, body }),
      ),
    onSuccess: (result) => {
      queryClient.setQueryData<MilestoneInterviewView>(key(projectId, milestoneId), (view) =>
        view
          ? {
              ...view,
              draft: result.draft,
              chat: result.redraft?.kind === "done" ? result.redraft.chat : view.chat,
            }
          : view,
      );
      void queryClient.invalidateQueries({ queryKey: key(projectId, milestoneId) });
      void queryClient.invalidateQueries({ queryKey: ["milestone-interviews-waiting"] });
      void queryClient.invalidateQueries({ queryKey: ["roadmap"] });
    },
  });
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
