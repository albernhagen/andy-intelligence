import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { unwrap, useApi } from "./api";
import { useLivePoll } from "./live";
import { useWrite } from "./queries";

/** Ideas and Up next writes (ADR-0075, AI-999, AI-1081); split from `queries.ts` (AI-1099). */

/** Moves a ticket between Ideas and Up next, or reorders Up next (ADR-0075). */
export function useSetUpNext(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({
      ticketId,
      upNext,
      rank,
    }: {
      ticketId: string;
      upNext: boolean;
      rank?: string | null;
    }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/up-next", {
          params: { path: { projectId, ticketId } },
          body: { upNext, rank: rank ?? null },
        }),
      ),
    undefined,
    undefined,
    { awaitRefetch: true },
  );
}

/** Moves several Ideas to Up next at once, in this order (AI-999); skips come back with why. */
export function useSetUpNextMany(projectId: string) {
  const api = useApi();
  return useWrite(async (ticketIds: string[]) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/up-next", {
        params: { path: { projectId } },
        body: { ticketIds },
      }),
    ),
  );
}

/** Most ideas one `POST …/up-next` call takes; Board → Ideas sends bigger picks in parts. */
export const IDEA_BATCH_MAX = 50;

/**
 * Board → Ideas (AI-1081): Drop cancels each idea with one reason for its history; Undo moves
 * each back to Backlog, where it lands in Ideas. One refetch after the batch. Resolves with the
 * ids that failed, so the view can say which and keep them listed.
 */
export function useIdeaStageWrites(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const each = async (ids: readonly string[], write: (ticketId: string) => Promise<unknown>) => {
    const failed: string[] = [];
    for (const ticketId of ids) {
      try {
        await write(ticketId);
      } catch {
        failed.push(ticketId);
      }
    }
    void queryClient.invalidateQueries();
    return failed;
  };
  return {
    drop: (ids: readonly string[]) =>
      each(ids, async (ticketId) =>
        unwrap(
          await api.POST("/api/projects/{projectId}/tickets/{ticketId}/cancel", {
            params: { path: { projectId, ticketId } },
            body: { reason: "Dropped in ideas review" },
          }),
        ),
      ),
    restore: (ids: readonly string[]) =>
      each(ids, async (ticketId) =>
        unwrap(
          await api.POST("/api/projects/{projectId}/tickets/{ticketId}/stage", {
            params: { path: { projectId, ticketId } },
            body: { to: "backlog", force: false, reason: "Undo: dropped in ideas review" },
          }),
        ),
      ),
    /** Undo of Move to Up next: back to Ideas. */
    leaveUpNext: (ids: readonly string[]) =>
      each(ids, async (ticketId) =>
        unwrap(
          await api.POST("/api/projects/{projectId}/tickets/{ticketId}/up-next", {
            params: { path: { projectId, ticketId } },
            body: { upNext: false, rank: null },
          }),
        ),
      ),
  };
}

const reviewKey = (projectId: string) => ["idea-review", projectId] as const;

/** The project's latest ideas review (AI-1292); `review` null before the first. */
export function useIdeaReview(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: reviewKey(projectId),
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/ideas/review", {
          params: { path: { projectId } },
        }),
      ),
  });
}

/**
 * Reviews every idea now (AI-1292): one chat turn, up to a minute. Moves nothing, so only the
 * review's own read is replaced; a failed turn comes back as a `failed` review saying why.
 */
export function useReviewIdeas(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    // `null`: no variables; ActionButton passes them through.
    mutationFn: async (_none: null) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/ideas/review", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: reviewKey(projectId) }),
  });
}
