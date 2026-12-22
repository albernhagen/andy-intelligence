import { useQuery } from "@tanstack/react-query";
import { unwrap, useApi } from "./api";
import { useLivePoll } from "./live";
import { useWrite } from "./queries";

/**
 * Releases, their targets and Andy's promote and rollback requests (AI-199: M6.12). Split from
 * `queries.ts` (AI-1099).
 */

/**
 * One environment's deployments, newest first, each with its release notes (AI-189: M6.10, over
 * AI-183: M6.9's listing). Polled slowly, so a deploy that finishes shows up.
 */
export function useReleases(projectId: string, env: "prod" | "dev") {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["releases", projectId, env],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/releases", {
          params: { path: { projectId }, query: { env } },
        }),
      ),
  });
}

/**
 * What promote would ship by default (AI-199: M6.12): the newest dev deployments from the
 * releases listing, which the component reads with the domain's rules. Only read when the project
 * has dev; rollback reads each environment's own listing (AI-550).
 */
export function useReleaseTargets(projectId: string, withDev: boolean) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["release-targets", projectId],
    enabled: withDev,
    queryFn: async () => ({
      dev: unwrap(
        await api.GET("/api/projects/{projectId}/releases", {
          params: { path: { projectId }, query: { env: "dev", limit: 20 } },
        }),
      ).items.map((i) => i.deployment),
    }),
  });
}

/** A project's recent promote and rollback requests, newest first (AI-199: M6.12). */
export function useReleaseRequests(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["release-requests", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/releases/requests", {
          params: { path: { projectId }, query: { limit: 5 } },
        }),
      ).requests,
  });
}

/** Andy's promote to prod (AI-199: M6.12): records a request and starts release.yml. */
export function usePromote(projectId: string) {
  const api = useApi();
  return useWrite(async (body: { digest?: string }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/releases/promote", {
        params: { path: { projectId } },
        body,
      }),
    ),
  );
}

/** Andy's rollback (AI-199: M6.12): records a request and starts release.yml. */
export function useRollback(projectId: string) {
  const api = useApi();
  return useWrite(async (body: { environment?: "prod" | "dev"; revision?: string }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/releases/rollback", {
        params: { path: { projectId } },
        body,
      }),
    ),
  );
}
