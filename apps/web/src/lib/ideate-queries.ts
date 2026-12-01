import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  IdeateChatStreamEvent,
  type IdeateChatTurnResult,
  type IdeateChatView,
} from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { readSse } from "@/lib/brief-chat";

/** The ideate chat's reads and writes (AI-433, ADR-0180). */

const key = (projectId: string) => ["ideate-chat", projectId];

/** The conversation, whether chat is on, and the proposal to record. */
export function useIdeateChat(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: key(projectId),
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/ideate/chat", {
          params: { path: { projectId } },
        }),
      ) as IdeateChatView,
  });
}

/** Sends one message to the ideate chat and streams Claude's reply. */
export function useSendIdeateChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<{ message: string; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<IdeateChatTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<IdeateChatTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "" });
      const ended: { result: IdeateChatTurnResult | null } = { result: null };
      try {
        const res = await api.POST("/api/projects/{projectId}/ideate/chat", {
          params: { path: { projectId } },
          body: { message },
          parseAs: "stream",
        });
        if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
        await readSse<IdeateChatStreamEvent>(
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
          IdeateChatStreamEvent,
        );
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<IdeateChatView>(key(projectId), (view) =>
            view ? { ...view, chat: done.chat, draft: done.draft } : view,
          );
        }
        void queryClient.invalidateQueries({ queryKey: key(projectId) });
        return done;
      } catch (err) {
        setError(err);
        return null;
      } finally {
        setStreaming(null);
      }
    },
    [api, projectId, queryClient],
  );

  return { send, streaming, error, result, sending: streaming !== null };
}

/** Starts the ideate chat over: the conversation and its proposal go. */
export function useClearIdeateChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await api.DELETE("/api/projects/{projectId}/ideate/chat", {
        params: { path: { projectId } },
      });
      if (!res.response.ok) unwrap({ ...res, data: undefined });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key(projectId) }),
  });
}

/** Records the proposal: the epic in Ideas and its spec draft PR. Everything refetches. */
export function useRecordIdeateChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/ideate/chat/record", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}
