import { useQuery } from "@tanstack/react-query";
import { DEFAULT_SIZE_TIERS, RoutingConfig } from "@andy/contracts";
import { unwrap, useApi, type Wire } from "./api";
import { useLivePoll } from "./live";
import { useWrite } from "./queries";

/**
 * Model routing's reads and writes (AI-243: M9.8), global and per project. Split from
 * `queries.ts` (AI-1099).
 */

/**
 * Which tier each ticket size runs on in `projectId`'s routing (AI-634), for labels like "strong
 * (from size)". The defaults until the routing is read, or when it can't be.
 */
export function useSizeTiers(projectId: string): RoutingConfig["sizeTiers"] {
  const routing = useRouting(projectId);
  return routing.data?.projects[0]?.effective.sizeTiers ?? DEFAULT_SIZE_TIERS;
}

/**
 * Model routing (AI-243: M9.8): global, and each project's own and effective routing. With
 * `projectId` (project settings → Models, AI-435) only that project is read.
 */
export function useRouting(projectId?: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: projectId ? ["routing", projectId] : ["routing"],
    // The generated types read enum-keyed records as partial; the contract's schema restores them.
    queryFn: async () => {
      const view = unwrap(
        await api.GET("/api/routing", projectId ? { params: { query: { projectId } } } : {}),
      );
      return {
        global: RoutingConfig.parse(view.global),
        projects: view.projects.map((p) => ({
          projectId: p.projectId,
          config: p.config ? RoutingConfig.parse(p.config) : null,
          effective: RoutingConfig.parse(p.effective),
        })),
        truncated: view.truncated,
      };
    },
  });
}

type RoutingSaveBody = Pick<RoutingConfig, "providers" | "tiers" | "groups"> & {
  ifUpdatedAt: string | null;
  reason?: string | undefined;
};

/** Saves global (`projectId` null) or one project's routing; refusals carry the API's details. */
export function useSaveRouting(projectId: string | null) {
  const api = useApi();
  return useWrite(async (body: RoutingSaveBody) =>
    projectId === null
      ? unwrap(await api.PUT("/api/routing", { body: body as Wire<RoutingSaveBody> }))
      : unwrap(
          await api.PUT("/api/projects/{projectId}/routing", {
            params: { path: { projectId } },
            body: body as Wire<RoutingSaveBody>,
          }),
        ),
  );
}

/** Saves what a project runs on as its own routing (AI-439): the setup step and its settings. */
export function useConfirmRouting(projectId: string) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/routing/confirm", {
        params: { path: { projectId } },
      }),
    ),
  );
}

/** Global routing's changes, newest first (AI-275); a project's are in its settings log. */
export function useRoutingChanges() {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["routing-changes"],
    queryFn: async () => unwrap(await api.GET("/api/routing/changes")),
  });
}

/** Reverts a routing change, global or a project's; refusals carry the API's reason. */
export function useRevertRoutingChange() {
  const api = useApi();
  return useWrite(async (changeId: string) =>
    unwrap(
      await api.POST("/api/routing/changes/{changeId}/revert", {
        params: { path: { changeId } },
      }),
    ),
  );
}
