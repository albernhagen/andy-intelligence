import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BriefAnswers } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";

/** The Brief page's read and write (AI-484); MCP `read_brief` and `edit_brief` reach the same. */

export function useBriefCurrent(projectId: string) {
  const api = useApi();
  const poll = useLivePoll("slow");
  return useQuery({
    ...poll,
    // Polls only while a brief PR is open, to see it merge; otherwise focus refetches it.
    refetchInterval: (q: { state: { data: unknown } }) => {
      const d = q.state.data as { pullRequest?: unknown } | undefined;
      return d?.pullRequest ? poll.refetchInterval(q) : false;
    },
    queryKey: ["brief-current", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/brief/current", {
          params: { path: { projectId } },
        }),
      ),
  });
}

export function useEditBrief(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (answers: BriefAnswers) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/brief/edit", {
          params: { path: { projectId } },
          body: answers,
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["brief-current", projectId] });
      await queryClient.invalidateQueries({ queryKey: ["brief", projectId] });
    },
  });
}
