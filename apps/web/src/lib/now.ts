import { useQuery } from "@tanstack/react-query";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll, type Pace } from "@/lib/live";

/** The start of Andy's local day: "shipped today" counts from here. */
function startOfToday(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/**
 * `GET /api/now` (AI-545): running, stuck and shipped-today tickets. The inbox's Now strip polls
 * it at the live pace (fast while a task runs); the Board's In flight tab count (AI-958) at the
 * slow pace. Both share one cache, so the tab reads nothing extra while the strip is on screen.
 */
export function useNow(projectId: string | undefined, pace: Pace = "live") {
  const api = useApi();
  const since = startOfToday();
  return useQuery({
    // Only the live pace speeds up while a task runs: a slow reader stays at the idle pace.
    ...useLivePoll<{ counts: { running: number } }>(
      pace,
      pace === "live" ? (d) => d.counts.running > 0 : undefined,
    ),
    queryKey: ["now", projectId ?? null, since],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/now", {
          params: { query: { since, ...(projectId ? { project: projectId } : {}) } },
        }),
      ),
  });
}
