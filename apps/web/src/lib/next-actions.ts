import { useQuery } from "@tanstack/react-query";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";

/**
 * `GET /api/projects/{id}/next-actions` (AI-445): what to do next in the project, the same list
 * MCP `next_actions` gives. Polled at the slow pace: it moves when setup steps or tickets do.
 */
export function useNextActions(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["next-actions", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/next-actions", {
          params: { path: { projectId } },
        }),
      ),
  });
}
