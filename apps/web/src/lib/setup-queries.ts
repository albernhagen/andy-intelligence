import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type MarkStepBody } from "@andy/contracts";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";
import { useMilestones, useProjects } from "@/lib/queries";
import type { SetupFacts } from "@andy/domain";

/** The setup path's reads and writes (AI-373), over routes the API already had plus GET brief. */

export function useBriefStatus(projectId: string, enabled = true) {
  const api = useApi();
  const poll = useLivePoll("slow");
  return useQuery({
    ...poll,
    // Merged is final for this path: stop polling, so an open tab costs no more code-host reads.
    refetchInterval: (q: { state: { data: unknown } }) => {
      const d = q.state.data as { readable?: boolean; onDefaultBranch?: boolean } | undefined;
      return d?.readable && d.onDefaultBranch ? false : poll.refetchInterval(q);
    },
    enabled,
    queryKey: ["brief", projectId],
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/brief", { params: { path: { projectId } } })),
  });
}

/**
 * The onboarding steps (AI-381), polled so a step done in GitHub ticks itself off; the API caches
 * its code-host reads (ADR-0028). Polling stops once every step is done.
 */
export function useOnboarding(projectId: string, enabled: boolean) {
  const api = useApi();
  const poll = useLivePoll("slow");
  return useQuery({
    ...poll,
    refetchInterval: (q: { state: { data: unknown } }) =>
      (q.state.data as { complete?: boolean } | undefined)?.complete
        ? false
        : poll.refetchInterval(q),
    enabled,
    queryKey: ["onboarding", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/onboarding", {
          params: { path: { projectId }, query: {} },
        }),
      ),
  });
}

/** "Check again": reads the code host afresh (the API allows it every 10 s at most). */
export function useCheckAgain(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/onboarding", {
          params: { path: { projectId }, query: { refresh: "true" } },
        }),
      ),
    onSuccess: (data) => queryClient.setQueryData(["onboarding", projectId], data),
  });
}

/** Marks a GitHub or terminal step done by hand, or clears the mark (owner only). */
export function useMarkStep(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: MarkStepBody) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/onboarding/marks", {
          params: { path: { projectId } },
          body,
        }),
      ),
    onSuccess: (data) => queryClient.setQueryData(["onboarding", projectId], data),
  });
}

/** Starts the proving refine on an Up-next ticket: the ticket page's own route. */
export function useStartRefine(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ticketId: string) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/runs", {
          params: { path: { projectId, ticketId } },
          body: { step: "refine" },
        }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["onboarding", projectId] }),
  });
}

/**
 * Everything the setup steps read. `facts` is undefined until every read answered; `error` is the
 * first failed read, so the caller shows it instead of guessing a step.
 */
export function useSetupFacts(projectId: string, enabled = true) {
  const projects = useProjects();
  const brief = useBriefStatus(projectId, enabled);
  const onboarding = useOnboarding(projectId, enabled);
  // AI-747, AI-961: an approved milestone means the plan step is done.
  const milestones = useMilestones(projectId, enabled);
  const project = projects.data?.find((p) => p.id === projectId);
  const error = projects.error ?? brief.error ?? onboarding.error ?? null;
  const ready = project !== undefined && brief.data !== undefined && onboarding.data !== undefined;
  const facts: SetupFacts | undefined = ready
    ? {
        briefOnDefaultBranch: brief.data.readable ? brief.data.onDefaultBranch : null,
        onboarding: onboarding.data,
        // A failed milestones read leaves the plan step not done.
        milestones: milestones.data
          ? {
              total: milestones.data.length,
              approved: milestones.data.filter((m) => m.status === "approved").length,
            }
          : null,
      }
    : undefined;
  const retry = () => {
    void projects.refetch();
    void brief.refetch();
    void onboarding.refetch();
    void milestones.refetch();
  };
  return {
    facts,
    project,
    brief: brief.data,
    error,
    retry,
  };
}
