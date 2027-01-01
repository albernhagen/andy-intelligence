import { useQuery } from "@tanstack/react-query";
import type {
  AlertIdentitySetting,
  AutoMerge,
  MergeMode,
  DeployKind,
  EnvironmentPolicy,
  ProjectAutonomy,
  ProjectPriority,
  Size,
  DefaultWorker,
  WeeklyReviewSwitches,
} from "@andy/contracts";
import { unwrap, useApi } from "./api";
import { useLivePoll } from "./live";
import { useWrite } from "./queries";

/**
 * A project's own settings: create, update, autonomy, logo and the settings change log (M4.12).
 * Split from `queries.ts` (AI-1099).
 */

export function useCreateProject() {
  const api = useApi();
  return useWrite(async (body: { name: string; key: string; repos: string[] }) =>
    unwrap(await api.POST("/api/projects", { body })),
  );
}

/** Project settings (ADR-0054: autoRefine; ADR-0063: autoBuild; ADR-0050: planApproval). */
export function useUpdateProject(projectId: string) {
  const api = useApi();
  return useWrite(
    async (body: {
      autoRefine?: boolean;
      autoBump?: boolean;
      autopilot?: boolean;
      autoCatchUp?: boolean;
      autoPlan?: boolean;
      systemReviews?: WeeklyReviewSwitches;
      dailyQuestionCap?: number;
      autoBuild?: boolean;
      buildEnabled?: boolean;
      autoMerge?: AutoMerge;
      mergeMode?: MergeMode;
      runsAtOnce?: number;
      parallelBuilds?: boolean;
      epicRunsAtOnce?: number;
      dispatchPriority?: ProjectPriority;
      paused?: boolean;
      milestonesInOrder?: boolean;
      autoBuildMaxSize?: Size | null;
      defaultWorker?: DefaultWorker;
      emailNotifications?: boolean;
      environments?: EnvironmentPolicy;
      deployKind?: DeployKind;
      /** AI-1517: an own workflow's file and live URL. */
      deployWorkflow?: string;
      deployUrl?: string | null;
      checkCommands?: string[];
      e2eCommand?: string;
      /** AI-1375: an email, "off" (kept off), or null for the prod GCP project's default. */
      alertIdentity?: AlertIdentitySetting | null;
    }) =>
      unwrap(
        await api.PATCH("/api/projects/{projectId}", { params: { path: { projectId } }, body }),
      ),
  );
}

/**
 * Autonomy (AI-776, ADR-0277): puts the project on a level, every switch it covers in one
 * settings change. Same service as MCP `set_setting` `autonomy`, which may only tighten merge mode.
 */
export function useSetAutonomy(projectId: string) {
  const api = useApi();
  return useWrite(async (level: ProjectAutonomy) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/autonomy", {
        params: { path: { projectId } },
        body: { level },
      }),
    ),
  );
}

/** A project's settings change log (M4.12), newest first. */
export function useSettingsChanges(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["settings-changes", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/config-changes", {
          params: { path: { projectId } },
        }),
      ),
  });
}

/** Andy's revert of one settings change: before values back, logged as a new change. */
export function useRevertSettingsChange(projectId: string) {
  const api = useApi();
  return useWrite(async (changeId: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/config-changes/{changeId}/revert", {
        params: { path: { projectId, changeId } },
      }),
    ),
  );
}

/**
 * A project's logo (AI-393), fetched only while it has one and once per `logoUpdatedAt`: the
 * stamp is in the key, so a new upload refetches and an unchanged one never does.
 */
export function useProjectLogo(projectId: string, logoUpdatedAt: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: ["project-logo", projectId, logoUpdatedAt],
    enabled: logoUpdatedAt !== null,
    staleTime: Infinity,
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/logo", { params: { path: { projectId } } })),
  });
}

/** Uploads a logo (AI-393); the API refuses a bad file with its reason. */
export function useSetProjectLogo(projectId: string) {
  const api = useApi();
  return useWrite(async (body: { format: "svg" | "png"; data: string }) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/logo", { params: { path: { projectId } }, body }),
    ),
  );
}

/** Removes the logo (AI-393): the default mark shows again. */
export function useRemoveProjectLogo(projectId: string) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(await api.DELETE("/api/projects/{projectId}/logo", { params: { path: { projectId } } })),
  );
}
