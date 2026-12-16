import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";

/**
 * The plan change's reads and writes (AI-774): one per project, at `/p/<project>/plan`. Every
 * write reads the page again, so the plan change shows its new state in place.
 */

const viewKey = (projectId: string) => ["plan-change", projectId] as const;

export function usePlanChange(projectId: string) {
  const api = useApi();
  return useQuery({
    // A running draft polls fast so the page turns into the proposal when it lands.
    ...useLivePoll<{ planChange: { status: string } | null }>(
      "slow",
      (v) => v.planChange?.status === "drafting" || v.planChange?.status === "approving",
    ),
    queryKey: viewKey(projectId),
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/plan-change", {
          params: { path: { projectId } },
        }),
      ),
    enabled: projectId !== "",
  });
}

export function usePlanChangeWrites(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const path = { params: { path: { projectId } } };
  const settled = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: viewKey(projectId) }),
      queryClient.invalidateQueries({ queryKey: ["plan-changes-waiting"] }),
    ]);
  const draft = useMutation({
    mutationFn: async (note?: string) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan-change/draft", {
          ...path,
          body: note ? { note } : {},
        }),
      ),
    onSettled: settled,
  });
  const answer = useMutation({
    mutationFn: async ({ index, text }: { index: number; text: string }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan-change/answers", {
          ...path,
          body: { answers: { [String(index)]: text } },
        }),
      ),
    onSettled: settled,
  });
  const approve = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan-change/decision", {
          ...path,
          body: { decision: "approved" },
        }),
      ),
    onSettled: settled,
  });
  const sendBack = useMutation({
    mutationFn: async (reason: string) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan-change/decision", {
          ...path,
          body: { decision: "rejected", reason },
        }),
      ),
    onSettled: settled,
  });
  const discard = useMutation({
    mutationFn: async () => unwrap(await api.DELETE("/api/projects/{projectId}/plan-change", path)),
    onSettled: settled,
  });
  return { draft, answer, approve, sendBack, discard };
}

/** Plan changes waiting for Andy (answer and approve, or drafting stopped), for the inbox. */
export function useWaitingPlanChanges(projectId?: string) {
  const api = useApi();
  const waiting = useQuery({
    ...useLivePoll("slow"),
    queryKey: ["plan-changes-waiting"],
    queryFn: async () => unwrap(await api.GET("/api/plan-changes/waiting")),
  });
  const shown = (waiting.data ?? []).filter((w) => !projectId || w.projectId === projectId);
  return { shown, error: waiting.error, refetch: waiting.refetch };
}
