import { useCallback, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PlanChatStreamEvent,
  type BriefAnswers,
  type BriefChatTurnResult,
  type BriefChatView,
  type MarkStepBody,
  type PlanChatTurnResult,
  type PlanChatView,
  type ProjectPlan,
} from "@andy/contracts";
import { readSse } from "@/lib/brief-chat";
import { nextMilestoneNumber, plainAnswer } from "@andy/domain";
import { unwrap, useApi } from "@/lib/api";
import { useLivePoll } from "@/lib/live";
import { toast } from "@/components/ui/toast";
import { errorText } from "@/lib/api";
import { useMilestones, useProjects } from "@/lib/queries";
import { SaidError } from "@/lib/query-client";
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
    onSuccess: (data) => {
      queryClient.setQueryData(["onboarding", projectId], data);
      // The board's What's next card shows the next setup step (AI-445).
      void queryClient.invalidateQueries({ queryKey: ["next-actions", projectId] });
    },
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
    onSuccess: (data) => {
      queryClient.setQueryData(["onboarding", projectId], data);
      // The board's What's next card shows the next setup step (AI-445).
      void queryClient.invalidateQueries({ queryKey: ["next-actions", projectId] });
    },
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

/** The project's plan, polled so a plan a plan-project task proposes shows without a reload. */
export function useProjectPlan(projectId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    enabled,
    queryKey: ["project-plan", projectId],
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/plan", { params: { path: { projectId } } })),
  });
}

/** Submits the brief through the same route and service as MCP `submit_brief`. */
export function useSubmitBrief(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (answers: BriefAnswers) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/brief", {
          params: { path: { projectId } },
          body: answers,
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["brief", projectId] });
      // AI-412: an opened brief PR clears the stored draft.
      await queryClient.invalidateQueries({ queryKey: ["brief-draft", projectId] });
    },
  });
}

/** Starts a plan-project agent task (AI-134's route, as MCP `start_plan_project`). */
export function useStartPlanTask(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan/agent-task", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

/**
 * The milestone name plan approval gives planned milestone `i` (`project-plan.ts`): new ones are
 * numbered from the approved plan's `numberFrom`, skipping adopted items (AI-748). Null for an
 * adopted item: it keeps its own name and is found by id.
 */
export function plannedMilestoneName(plan: ProjectPlan, i: number): string | null {
  const items = plan.proposal.milestones;
  const item = items[i];
  if (!item || item.milestoneId) return null;
  const before = items.slice(0, i).filter((m) => !m.milestoneId).length;
  return `M${(plan.numberFrom ?? 1) + before}: ${plainAnswer(item.title)}`;
}

/**
 * What each planned item will be called once approved (AI-748): an adopted item, its existing
 * milestone's name; a new one, `M<N>: <title>` numbered after the project's highest `M<N>` (the
 * approved plan's own `numberFrom` once approval started). `milestones`: the project's, when read.
 */
export function plannedLabels(
  plan: ProjectPlan,
  milestones: readonly { id: string; name: string; status?: string }[] | undefined,
): { label: string; adopted: boolean; parked: boolean }[] {
  // Until the project's milestones are read, new items show no number rather than a wrong one.
  const from = plan.numberFrom ?? (milestones ? nextMilestoneNumber(milestones) : null);
  let next = from ?? 0;
  return plan.proposal.milestones.map((m) => {
    const title = plainAnswer(m.title);
    if (m.milestoneId) {
      const found = milestones?.find((x) => x.id === m.milestoneId);
      return { label: found?.name ?? title, adopted: true, parked: found?.status === "parked" };
    }
    return { label: from === null ? title : `M${next++}: ${title}`, adopted: false, parked: false };
  });
}

/** A park that failed after the plan was approved: the step moves on, so a toast says it (not inline). */
export class PlanParkError extends SaidError {}

/**
 * Approves the plan, then parks the milestones Andy chose to park. Approval creates every
 * milestone approved with its case (ADR-0149); each park is the owner's logged status change, as
 * on the roadmap. A park that fails leaves that milestone approved and reports which.
 */
export function useApprovePlan(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ parked }: { parked: number[] }) => {
      const decided = unwrap(
        await api.POST("/api/projects/{projectId}/plan/decision", {
          params: { path: { projectId } },
          body: { decision: "approved" },
        }),
      );
      if (parked.length === 0) return { plan: decided.plan, parked: [] as string[] };
      let milestones;
      try {
        milestones = unwrap(
          await api.GET("/api/projects/{projectId}/milestones", {
            params: { path: { projectId } },
          }),
        );
      } catch (err) {
        throw new PlanParkError(
          `Approved, but couldn't load milestones to park: ${errorText(err)}`,
          {
            cause: err,
          },
        );
      }
      const names: string[] = [];
      for (const i of parked) {
        // The approved plan carries `numberFrom`, fixed when approval started (AI-748).
        const adopted = decided.plan.proposal.milestones[i]?.milestoneId;
        const named = plannedMilestoneName(decided.plan, i);
        const found = milestones.find((m) => (adopted ? m.id === adopted : m.name === named));
        const name = found?.name ?? named ?? `milestone ${i + 1}`;
        if (!found) throw new PlanParkError(`Approved, but couldn't find ${name} to park it`);
        try {
          unwrap(
            await api.PATCH("/api/projects/{projectId}/milestones/{milestoneId}", {
              params: { path: { projectId, milestoneId: found.id } },
              body: { status: "parked" },
            }),
          );
        } catch (err) {
          throw new PlanParkError(`Approved, but couldn't park ${name}: ${errorText(err)}`, {
            cause: err,
          });
        }
        names.push(name);
      }
      return { plan: decided.plan, parked: names };
    },
    // On the hook, not the caller: an approved plan moves the page to the next step, which
    // unmounts the approve step and would drop its error, so a park that failed is said here. A
    // failed approval keeps the step, which shows that error inline.
    onError: (err) => {
      if (!(err instanceof PlanParkError)) return;
      toast({
        title: "A milestone wasn't parked",
        description: `${errorText(err)}. It is approved; park it on the roadmap.`,
        tone: "destructive",
      });
    },
    onSettled: () => queryClient.invalidateQueries(),
  });
}

/**
 * Answers one of the waiting plan's questions (AI-486); the last required answer redrafts the plan
 * on the server (a chat turn, or a plan-project task) and the result says which.
 */
export function useAnswerPlanQuestion(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: { draftedAt: string; question: number; answer: string }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan/answers", {
          params: { path: { projectId } },
          body,
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

/** "Redraft with answers" (AI-486): once every required question is answered. */
export function useRedraftPlan(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan/redraft", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

/** Sends the plan back with Andy's note: the API's rejection with a reason. */
export function useSendBackPlan(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (reason: string) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/plan/decision", {
          params: { path: { projectId } },
          body: { decision: "rejected", reason },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

/**
 * Everything the setup steps read. `facts` is undefined until every read answered; `error` is the
 * first failed read, so the caller shows it instead of guessing a step.
 */
export function useSetupFacts(projectId: string, enabled = true) {
  const projects = useProjects();
  const brief = useBriefStatus(projectId, enabled);
  const plan = useProjectPlan(projectId, enabled);
  const onboarding = useOnboarding(projectId, enabled);
  // AI-747: a project planned before this path has milestones and no stored plan.
  const milestones = useMilestones(projectId, enabled);
  const project = projects.data?.find((p) => p.id === projectId);
  const error = projects.error ?? brief.error ?? plan.error ?? onboarding.error ?? null;
  const ready =
    project !== undefined &&
    brief.data !== undefined &&
    plan.data !== undefined &&
    onboarding.data !== undefined;
  const facts: SetupFacts | undefined = ready
    ? {
        briefOnDefaultBranch: brief.data.readable ? brief.data.onDefaultBranch : null,
        plan: plan.data.plan,
        onboarding: onboarding.data,
        // A failed milestones read counts only a stored plan, as before.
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
    void plan.refetch();
    void onboarding.refetch();
    void milestones.refetch();
  };
  return {
    facts,
    project,
    brief: brief.data,
    plan: plan.data?.plan ?? null,
    error,
    retry,
  };
}

/** The project's latest brief draft (AI-412), polled while a draft-brief task may land one. */
export function useBriefDraft(projectId: string, polling: boolean) {
  const api = useApi();
  const poll = useLivePoll("slow");
  return useQuery({
    ...poll,
    refetchInterval: (q) => (polling ? poll.refetchInterval(q) : false),
    queryKey: ["brief-draft", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/brief/draft", {
          params: { path: { projectId } },
        }),
      ),
  });
}

/** Starts a draft-brief agent task on the notes; feedback redrafts the stored draft. */
export function useStartBriefDraft(projectId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: async (body: { notes: string; feedback?: string }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/brief/draft/agent-task", {
          params: { path: { projectId } },
          body,
        }),
      ),
  });
}

/**
 * Answers one of the brief draft's questions (AI-502); the last required answer redrafts the brief
 * on the server (a brief chat turn, or a draft-brief task) and the result says which.
 */
export function useAnswerBriefQuestion(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: { draftedAt: string; question: number; answer: string }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/brief/draft/answers", {
          params: { path: { projectId } },
          body,
        }),
      ),
    onSuccess: (result) => {
      queryClient.setQueryData(["brief-draft", projectId], { draft: result.draft });
      void queryClient.invalidateQueries({ queryKey: ["brief-chat", projectId] });
    },
  });
}

/** "Redraft with answers" for the brief (AI-502): once every required question is answered. */
export function useRedraftBrief(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/projects/{projectId}/brief/draft/redraft", {
          params: { path: { projectId } },
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["brief-draft", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["brief-chat", projectId] });
    },
  });
}

/** The brief chat (AI-421): the conversation, whether chat is on, and the latest draft. */
export function useBriefChat(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["brief-chat", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/brief/chat", {
          params: { path: { projectId } },
        }),
      ) as BriefChatView,
  });
}

/** A turn as it streams: the reply so far and the pages fetched. */
export interface BriefChatStreaming {
  message: string;
  text: string;
  fetches: { url: string; ok: boolean }[];
}

/**
 * Sends one message and streams Claude's reply (AI-421). When the turn ends, the conversation and
 * the draft are read from its result, so the form and the questions update at once.
 */
export function useSendBriefChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<BriefChatStreaming | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<BriefChatTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<BriefChatTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "", fetches: [] });
      const ended: { result: BriefChatTurnResult | null } = { result: null };
      try {
        const res = await api.POST("/api/projects/{projectId}/brief/chat", {
          params: { path: { projectId } },
          body: { message },
          parseAs: "stream",
        });
        if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
        await readSse(res.data as ReadableStream<Uint8Array>, (event) => {
          if (event.type === "text") {
            setStreaming((s) => s && { ...s, text: s.text + event.text });
          } else if (event.type === "fetch") {
            setStreaming((s) => s && { ...s, fetches: [...s.fetches, event] });
          } else if (event.type === "result") {
            ended.result = event.result;
          } else {
            throw new Error(event.error);
          }
        });
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<BriefChatView>(["brief-chat", projectId], (view) =>
            view ? { ...view, chat: done.chat, draft: done.draft } : view,
          );
          queryClient.setQueryData(["brief-draft", projectId], { draft: done.draft });
        }
        void queryClient.invalidateQueries({ queryKey: ["brief-chat", projectId] });
        return done;
      } catch (err) {
        setError(err);
        return null;
      } finally {
        setStreaming(null);
      }
    },
    [api, projectId, queryClient],
  );

  return { send, streaming, error, result, sending: streaming !== null };
}

/** Starts the brief chat over: the conversation goes, the draft stays (AI-421). */
export function useClearBriefChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await api.DELETE("/api/projects/{projectId}/brief/chat", {
        params: { path: { projectId } },
      });
      if (!res.response.ok) unwrap({ ...res, data: undefined });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["brief-chat", projectId] }),
  });
}

/** The plan chat (AI-432): the conversation, whether chat is on, and the project's plan. */
export function usePlanChat(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["plan-chat", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/plan/chat", {
          params: { path: { projectId } },
        }),
      ) as PlanChatView,
  });
}

/**
 * Sends one message to the plan chat and streams Claude's reply (AI-432). When the turn ends, the
 * plan is read from its result, so the milestones update at once and the setup path moves on.
 */
export function useSendPlanChat(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [streaming, setStreaming] = useState<{ message: string; text: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<PlanChatTurnResult | null>(null);

  const send = useCallback(
    async (message: string): Promise<PlanChatTurnResult | null> => {
      setError(null);
      setResult(null);
      setStreaming({ message, text: "" });
      const ended: { result: PlanChatTurnResult | null } = { result: null };
      try {
        const res = await api.POST("/api/projects/{projectId}/plan/chat", {
          params: { path: { projectId } },
          body: { message },
          parseAs: "stream",
        });
        if (!res.response.ok || !res.data) unwrap({ ...res, data: undefined });
        await readSse<PlanChatStreamEvent>(
          res.data as ReadableStream<Uint8Array>,
          (event) => {
            if (event.type === "text") {
              setStreaming((s) => s && { ...s, text: s.text + event.text });
            } else if (event.type === "result") {
              ended.result = event.result;
            } else {
              throw new Error(event.error);
            }
          },
          PlanChatStreamEvent,
        );
        const done = ended.result;
        if (!done) throw new Error("the reply stopped before it finished: send it again");
        setResult(done);
        if (done.kind === "done") {
          queryClient.setQueryData<PlanChatView>(["plan-chat", projectId], (view) =>
            view ? { ...view, chat: done.chat, plan: done.plan } : view,
          );
          queryClient.setQueryData(["project-plan", projectId], { plan: done.plan });
        }
        void queryClient.invalidateQueries({ queryKey: ["plan-chat", projectId] });
        return done;
      } catch (err) {
        setError(err);
        return null;
      } finally {
        setStreaming(null);
      }
    },
    [api, projectId, queryClient],
  );

  return { send, streaming, error, result, sending: streaming !== null };
}
