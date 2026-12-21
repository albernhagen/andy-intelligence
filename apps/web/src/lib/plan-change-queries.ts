import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlanChange } from "@andy/contracts";
import { planChangeApprovalRunning } from "@andy/domain";
import { unwrap, useApi } from "@/lib/api";
import { kickAutoPlan } from "@/lib/auto-plan-kick";
import { useLivePoll } from "@/lib/live";

/**
 * The plan change's reads and writes (AI-774): one per project, at `/p/<project>/plan`. Every
 * write reads the page again, so the plan change shows its new state in place.
 */

const viewKey = (projectId: string) => ["plan-change", projectId] as const;

type ApprovalFields = Pick<PlanChange, "status" | "approvalLeaseUntil" | "approvalQueuedAt">;

/**
 * AI-896: what a running approval has created so far, against the proposal's totals:
 * "1 of 1 milestones, 0 of 2 epics, 0 of 2 tickets created".
 */
export function planApprovalProgress(pc: PlanChange): string {
  const made = pc.created;
  const milestones = pc.proposal?.milestones ?? [];
  const epics = milestones.reduce((n, m) => n + m.epics.length, 0);
  const tickets = pc.proposal?.tickets.length ?? 0;
  return [
    `${made?.milestoneIds.length ?? 0} of ${milestones.length} milestones`,
    `${made?.epicIds.length ?? 0} of ${epics} epics`,
    `${made?.ticketIds.length ?? 0} of ${tickets} tickets created`,
  ].join(", ");
}

export function usePlanChange(projectId: string) {
  const api = useApi();
  return useQuery({
    // A running draft polls fast so the page turns into the proposal when it lands; so does an
    // approval creating its records in the background (AI-896).
    ...useLivePoll<{ planChange: ApprovalFields | null }>(
      "slow",
      (v) =>
        v.planChange?.status === "drafting" || planChangeApprovalRunning(v.planChange, new Date()),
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
    onSuccess: async (decided) => {
      // AI-546: the next epic's draft may be due. AI-896: not yet for a queued approval:
      // `usePlanApprovalFinished` kicks it when the poll sees it finish.
      if (!decided.queued) {
        kickAutoPlan(api, queryClient, projectId);
        await queryClient.invalidateQueries();
      }
    },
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

/**
 * AI-896: when the poll sees a queued approval this view watched finish, everything reloads (the
 * new milestones and tickets, the inbox row leaving) and auto-plan is kicked, as an inline
 * approval does on return.
 */
export function usePlanApprovalFinished(
  projectId: string,
  pc: Pick<PlanChange, "status" | "approvalQueuedAt"> | null | undefined,
) {
  const api = useApi();
  const queryClient = useQueryClient();
  const queued = pc?.status === "approving" && !!pc.approvalQueuedAt;
  const approved = pc?.status === "approved";
  const wasQueued = useRef(queued);
  useEffect(() => {
    const was = wasQueued.current;
    wasQueued.current = queued;
    if (was && approved) {
      kickAutoPlan(api, queryClient, projectId);
      void queryClient.invalidateQueries();
    }
  }, [api, queryClient, projectId, queued, approved]);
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
