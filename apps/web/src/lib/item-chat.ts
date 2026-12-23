import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ItemChatStreamEvent,
  type ChatAnchorRef,
  type ChatProposalDecision,
  type ItemChatTurnResult,
  type ItemChatView,
} from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { readSse } from "@/lib/sse";

/**
 * Chat with Andy Intelligence (AI-645): the drawer's conversation for one anchor. Send streams
 * the reply; Start over clears the conversation; Confirm or Dismiss settles a proposed action
 * (AI-646). MCP `chat` and `chat_confirm` reach the same conversation.
 */

const key = (projectId: string, anchor: ChatAnchorRef) => ["item-chat", projectId, anchor];

/**
 * The anchor the page shows: `ticket:<KEY>` on a ticket page, `run:<id>` on an agent task page,
 * `milestone:<id>` on a milestone page, else the project; null outside a project.
 */
export function anchorFromPath(
  pathname: string,
): { projectId: string; anchor: ChatAnchorRef } | null {
  const m = /^\/p\/([a-z][a-z0-9]{0,9})(?:\/([^/]+)\/([^/]+))?/.exec(pathname);
  if (!m) return null;
  const [, projectId = "", kind, encoded] = m;
  const raw = encoded ? decodeURIComponent(encoded) : undefined;
  if (kind === "t" && raw && /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/.test(raw)) {
    return { projectId, anchor: `ticket:${raw.toUpperCase()}` };
  }
  if (kind === "runs" && raw && /^[A-Za-z0-9_-]{1,128}$/.test(raw)) {
    return { projectId, anchor: `run:${raw}` };
  }
  if (kind === "m" && raw && /^[A-Za-z0-9_-]{1,64}$/.test(raw)) {
    return { projectId, anchor: `milestone:${raw}` };
  }
  return { projectId, anchor: "project" };
}

export function useItemChat(projectId: string, anchor: ChatAnchorRef, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: key(projectId, anchor),
    enabled,
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/chat", {
          params: { path: { projectId }, query: { anchor } },
        }),
      ),
  });
}

/** Sends one message and streams the reply; when it ends, the conversation refreshes. */
export function useSendChat(projectId: string, anchor: ChatAnchorRef) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<{ message: string; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<ItemChatTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<ItemChatTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "" });
      const ended: { result: ItemChatTurnResult | null } = { result: null };
      try {
        const res = await api.POST("/api/projects/{projectId}/chat", {
          params: { path: { projectId } },
          body: { anchor, message },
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
          ItemChatStreamEvent,
        );
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<ItemChatView>(key(projectId, anchor), (view) =>
            view ? { ...view, chat: done.chat } : view,
          );
        }
        void queryClient.invalidateQueries({ queryKey: key(projectId, anchor) });
        return done;
      } catch (err) {
        setError(err);
        return null;
      } finally {
        setStreaming(null);
      }
    },
    [api, projectId, anchor, queryClient],
  );

  const reset = useCallback(() => {
    setError(null);
    setResult(null);
  }, []);

  return { send, streaming, error, result, reset, sending: streaming !== null };
}

/** Start over: the anchor's conversation goes. */
export function useClearChat(projectId: string, anchor: ChatAnchorRef) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await api.DELETE("/api/projects/{projectId}/chat", {
        params: { path: { projectId }, query: { anchor } },
      });
      if (!res.response.ok) unwrap({ ...res, data: undefined });
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: key(projectId, anchor) }),
  });
}

/**
 * Confirm or Dismiss one proposed action (AI-646). The conversation refreshes either way: a stale
 * refusal marks the proposal stale on the server.
 */
export function useSettleProposal(
  projectId: string,
  anchor: ChatAnchorRef,
  decision: ChatProposalDecision["decision"],
) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (proposalId: string) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/chat/proposals/{proposalId}", {
          params: { path: { projectId, proposalId } },
          body: { anchor, decision },
        }),
      ),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: key(projectId, anchor) }),
  });
}
