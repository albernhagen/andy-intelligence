import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  SectionChatStreamEvent,
  type SectionChatTurnResult,
  type SectionChatView,
} from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { readSse } from "@/lib/brief-chat";

/**
 * Ask for changes (AI-742): the one chat box on the Product and Architecture pages. The
 * conversation and its proposed edits; send streams the reply; Keep and Discard settle one
 * proposal; start over clears the conversation. MCP `ask_for_changes` continues the same
 * conversation. Each change refreshes the pages' sections, which show the stored edits.
 */

const key = (projectId: string) => ["ask-for-changes", projectId];

export function useAskForChanges(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: key(projectId),
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/ask", { params: { path: { projectId } } })),
  });
}

/** Sends one ask and streams the reply; when it ends, the conversation and sections refresh. */
export function useSendAsk(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<{ message: string; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<SectionChatTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<SectionChatTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "" });
      const ended: { result: SectionChatTurnResult | null } = { result: null };
      try {
        const res = await api.POST("/api/projects/{projectId}/ask", {
          params: { path: { projectId } },
          body: { message },
          parseAs: "stream",
        });
        if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
        await readSse(
          res.data as ReadableStream<Uint8Array>,
          (event) => {
            if (event.type === "text") {
              setStreaming((s) => s && { ...s, text: s.text + event.text });
            } else if (event.type === "result") {
              ended.result = event.result;
            } else if (event.type === "error") {
              throw new Error(event.error);
            }
          },
          SectionChatStreamEvent,
        );
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<SectionChatView>(key(projectId), (view) =>
            view ? { ...view, chat: done.chat, proposals: done.proposals } : view,
          );
        }
        void queryClient.invalidateQueries({ queryKey: key(projectId) });
        void queryClient.invalidateQueries({ queryKey: ["sections", projectId] });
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

/** Keep or Discard one proposed edit, and start the chat over. */
export function useAskActions(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const onSuccess = () => {
    void queryClient.invalidateQueries({ queryKey: key(projectId) });
    void queryClient.invalidateQueries({ queryKey: ["sections", projectId] });
  };
  const settle = useMutation({
    mutationFn: async ({ id, action }: { id: string; action: "keep" | "discard" }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/ask/proposals/{proposalId}", {
          params: { path: { projectId, proposalId: id } },
          body: { action },
        }),
      ),
    onSuccess,
  });
  const clear = useMutation({
    mutationFn: async () => {
      const res = await api.DELETE("/api/projects/{projectId}/ask", {
        params: { path: { projectId } },
      });
      if (!res.response.ok) unwrap({ ...res, data: undefined });
    },
    onSuccess,
  });
  return { settle, clear };
}
