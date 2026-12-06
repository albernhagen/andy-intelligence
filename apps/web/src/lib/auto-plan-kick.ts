import type { QueryClient } from "@tanstack/react-query";
import type { Api } from "@/lib/api";

/** Auto-plan's sweep request (AI-546), without hooks, so query modules can call it too. */
const running = new Set<string>();

/** Starts one sweep for the project unless one from this tab is running; never throws. */
export function kickAutoPlan(api: Api, queryClient: QueryClient, projectId: string): void {
  if (running.has(projectId)) return;
  running.add(projectId);
  void api
    .POST("/api/projects/{projectId}/auto-plan", { params: { path: { projectId } } })
    .then(({ data }) => {
      if (data && data.started.length + data.failed.length + data.held > 0) {
        void queryClient.invalidateQueries();
      }
    })
    .catch(() => {})
    .finally(() => running.delete(projectId));
}
