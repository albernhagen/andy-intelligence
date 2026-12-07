import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { EpicDraftStreamEvent, type EpicDraftResult } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { readSse } from "@/lib/brief-chat";

/**
 * Drafting an epic's tickets (AI-527, ADR-0205): one request that drafts directly on Claude when
 * chat is on (the reply streams in, the new draft is stored when it ends) or, with chat off,
 * starts a plan-epic agent task. Everything is read again after, so the panel shows the new draft
 * (or the task) in place.
 */

type TicketPath = { projectId: string; ticketId: string };

export interface EpicDraft {
  start: () => Promise<EpicDraftResult | null>;
  /** While the request runs: when it started and the reply text so far. */
  streaming: { startedAt: number; text: string } | null;
  /** The last finished request's result; cleared by the next start. */
  result: EpicDraftResult | null;
  error: unknown;
}

export function useEpicDraft({ projectId, ticketId }: TicketPath): EpicDraft {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<EpicDraft["streaming"]>(null);
  const [result, setResult] = useState<EpicDraftResult | null>(null);
  const [error, setError] = useState<unknown>(null);

  const start = useCallback(async (): Promise<EpicDraftResult | null> => {
    setError(null);
    setResult(null);
    setStreaming({ startedAt: Date.now(), text: "" });
    const ended: { result: EpicDraftResult | null } = { result: null };
    try {
      const res = await api.POST("/api/projects/{projectId}/tickets/{ticketId}/breakdown/draft", {
        params: { path: { projectId, ticketId } },
        parseAs: "stream",
      });
      if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
      await readSse<EpicDraftStreamEvent>(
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
        EpicDraftStreamEvent,
      );
      if (!ended.result) throw new Error("the draft stopped before it finished: try again");
      setResult(ended.result);
      return ended.result;
    } catch (err) {
      setError(err);
      return null;
    } finally {
      setStreaming(null);
      await queryClient.invalidateQueries();
    }
  }, [api, projectId, ticketId, queryClient]);

  return { start, streaming, result, error };
}

/** Milliseconds since `startedAt`, ticking every second while `startedAt` is set. */
export function useElapsedMs(startedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startedAt]);
  return startedAt === null ? 0 : Math.max(0, now - startedAt);
}
