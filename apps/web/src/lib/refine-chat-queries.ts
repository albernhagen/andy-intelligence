import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  RefineChatStreamEvent,
  type RefineChatApplyResult,
  type RefineChatTurnResult,
  type RefineChatView,
} from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { readSse } from "@/lib/brief-chat";

/** The refine chat's reads and writes (AI-436, ADR-0187). */

const PATH = "/api/projects/{projectId}/tickets/{ticketId}/refine-chat";
const key = (projectId: string, ticketId: string) => ["refine-chat", projectId, ticketId];

/** The ticket's refine chat, its proposal, whether chat is on and whether it can run. */
export function useRefineChat(projectId: string, ticketId: string, enabled: boolean) {
  const api = useApi();
  return useQuery({
    queryKey: key(projectId, ticketId),
    enabled,
    queryFn: async () =>
      unwrap(await api.GET(PATH, { params: { path: { projectId, ticketId } } })) as RefineChatView,
  });
}

/** Sends one message to the refine chat and streams Claude's reply. */
export function useSendRefineChat(projectId: string, ticketId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<{ message: string; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<RefineChatTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<RefineChatTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "" });
      const ended: { result: RefineChatTurnResult | null } = { result: null };
      try {
        const res = await api.POST(PATH, {
          params: { path: { projectId, ticketId } },
          body: { message },
          parseAs: "stream",
        });
        if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
        await readSse<RefineChatStreamEvent>(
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
          RefineChatStreamEvent,
        );
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<RefineChatView>(key(projectId, ticketId), (view) =>
            view ? { ...view, chat: done.chat, draft: done.draft } : view,
          );
        }
        void queryClient.invalidateQueries({ queryKey: key(projectId, ticketId) });
        return done;
      } catch (err) {
        setError(err);
        return null;
      } finally {
        setStreaming(null);
      }
    },
    [api, projectId, ticketId, queryClient],
  );

  return { send, streaming, error, result, sending: streaming !== null };
}

/** Starts a ticket's refine chat over: the conversation and its proposal go. */
export function useClearRefineChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ticketId: string) => {
      const res = await api.DELETE(PATH, { params: { path: { projectId, ticketId } } });
      if (!res.response.ok) unwrap({ ...res, data: undefined });
    },
    // Every ticket's view: another one's `busyWith` clears too.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["refine-chat", projectId] }),
  });
}

/**
 * Applies the proposal to the ticket: its fields are written, its open gaps asked or assumed,
 * and the chat goes. Everything is read again after, so the panel shows the ticket as it is now.
 */
export function useApplyRefineChat(projectId: string, ticketId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST(`${PATH}/apply`, { params: { path: { projectId, ticketId } } }),
      ) as RefineChatApplyResult,
    onSettled: () => queryClient.invalidateQueries(),
  });
}
