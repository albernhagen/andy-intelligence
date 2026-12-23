import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { unwrap, useApi } from "./api";
import { useWrite } from "./queries";

/**
 * The architecture foundation (AI-494) and the platform files baseline (AI-496, AI-586): reads
 * and the owner's writes. Split from `queries.ts` (AI-1099).
 */

/** The architecture foundation's state (AI-494): overview, first ADR, AGENTS.md block. */
export function useArchitectureStatus(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["architecture", projectId],
    staleTime: 60_000,
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/architecture", {
          params: { path: { projectId } },
        }),
      ),
  });
}

/** Opens the architecture PR with what is missing (AI-494); owner only. */
export function useSeedArchitecture(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/architecture", {
          params: { path: { projectId } },
        }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["architecture", projectId] }),
  });
}

/**
 * Each repo's platform files: recorded version and drift (AI-496). Not polled: the API caches
 * the GitHub reads for 5 minutes; "Check again" reads afresh.
 */
export function useBaselineStatus(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["baseline", projectId],
    staleTime: 5 * 60_000,
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/baseline", {
          params: { path: { projectId }, query: {} },
        }),
      ),
  });
}

/**
 * Platform files rollouts (AI-1057): each platform change and every readable managed project's
 * state in it. Not polled, like the per-repo read it is built from (cached 5 minutes in the API).
 */
export function useBaselineRollouts() {
  const api = useApi();
  return useQuery({
    queryKey: ["baseline-rollouts"],
    staleTime: 5 * 60_000,
    queryFn: async () => unwrap(await api.GET("/api/baseline/rollouts", { params: { query: {} } })),
  });
}

/** "Check again" for the platform files: reads GitHub afresh (the API allows it every 10 s at most). */
export function useBaselineRecheck(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/baseline", {
          params: { path: { projectId }, query: { refresh: "true" } },
        }),
      ),
    onSuccess: (data) => {
      queryClient.setQueryData(["baseline", projectId], data);
      // AI-1057: the rollouts are built from the same cached reads.
      void queryClient.invalidateQueries({ queryKey: ["baseline-rollouts"] });
    },
  });
}

/**
 * Start catch-up (AI-522): opens a platform catch-up's ticket by hand, in the project's Up next.
 * The Baseline section refetches, so the row then links the ticket.
 */
export function useStartCatchUp(projectId: string) {
  const api = useApi();
  return useWrite(async (entryId: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/catch-ups", {
        params: { path: { projectId } },
        body: { entryId },
      }),
    ),
  );
}

/** "Open update PR" (AI-496): the App opens one PR bringing the repo to the platform files. */
export function useOpenBaselineUpdate(projectId: string) {
  const api = useApi();
  return useWrite(async (repo: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/baseline/update", {
        params: { path: { projectId } },
        body: { repo },
      }),
    ),
  );
}

/**
 * "Apply settings" (AI-694): the App applies the platform GitHub settings to one repo. Then the
 * repo status is read afresh (AI-705), so the card shows what GitHub holds now; that read is best
 * effort and never hides the apply's result.
 */
export function useApplyBaselineSettings(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (repo: string) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/baseline/settings", {
          params: { path: { projectId } },
          body: { repo },
        }),
      ),
    onSuccess: async () => {
      try {
        const fresh = unwrap(
          await api.GET("/api/projects/{projectId}/baseline", {
            params: { path: { projectId }, query: { refresh: "true" } },
          }),
        );
        queryClient.setQueryData(["baseline", projectId], fresh);
      } catch {
        // The apply's result still shows; Check again reads it later.
      }
      // A closed Needs-you ticket leaves the inbox and its count.
      await queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] !== "baseline",
      });
    },
  });
}

/**
 * The project's platform files configuration (AI-586, ADR-0217): every item's state, the deviation
 * count (Baseline's header and the settings nav) and catch-up skips. No GitHub reads.
 */
export function useBaselineConfig(projectId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: ["baseline-config", projectId],
    enabled,
    staleTime: 60_000,
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/baseline-config", {
          params: { path: { projectId } },
        }),
      ),
  });
}

export type SetBaselineItem = {
  kind: "path" | "rule";
  id: string;
  state: "follow" | "off" | "keep-local";
  reason?: string | null;
};

/** One item's Follow / Off / Keep local (AI-586): off and keep-local carry a reason. */
export function useSetBaselineItem(projectId: string) {
  const api = useApi();
  return useWrite(async (body: SetBaselineItem) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/baseline-config/items", {
        params: { path: { projectId } },
        body,
      }),
    ),
  );
}

/** The project's own required checks, the whole list; [] clears it (AI-795). */
export function useSetRequiredChecks(projectId: string) {
  const api = useApi();
  return useWrite(async (checks: string[]) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/baseline-config/required-checks", {
        params: { path: { projectId } },
        body: { checks },
      }),
    ),
  );
}

/** Skip a platform catch-up here with a reason, or (null) stop skipping it (AI-586). */
export function useSetCatchUpSkip(projectId: string) {
  const api = useApi();
  return useWrite(async (body: { catchUpId: string; reason: string | null }) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/baseline-config/catch-up-skips", {
        params: { path: { projectId } },
        body,
      }),
    ),
  );
}
