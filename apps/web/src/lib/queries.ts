import { useEffect, useRef } from "react";
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  NewWorkSort,
  MilestoneCase,
  MilestoneStatus,
  Run,
  WeeklyReviewType,
} from "@andy/contracts";
import { prOpeningState, type DoAllCluster, type DoAllSection } from "@andy/contracts";
import { ApiError, unwrap, useApi, type Wire } from "./api";
import { kickAutoPlan } from "./auto-plan-kick";
import { useLivePoll } from "./live";
import { withoutQuestion, type NeedsYou } from "./needs-you";

/**
 * Query hooks over the generated API client. One user, small data: every write refetches all.
 * Views stay current by tuned polling (`useLivePoll`, AI-9); the digest and GitHub refetch on focus.
 */

/** Subscription quota for the header gauge and banner; polled slowly (60 s). */
export function useQuota() {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["quota"],
    queryFn: async () => unwrap(await api.GET("/api/quota")),
  });
}

/**
 * What changed since `since` (AI-784): the What's new read (AI-159), whose `changes` hold the
 * product and tech groups. `since` must be stable across renders (it is the query key).
 */
export function useWhatChanged(projectId: string, since: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["whats-new", projectId, since],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/whats-new", {
          params: { path: { projectId }, query: { since } },
        }),
      ),
  });
}

/**
 * A project's setup checklist (AI-95: M5.15): five steps read from the repo. Each read is 14
 * code-host calls, so it isn't polled and stays fresh for 5 minutes (ADR-0028 cap): views and
 * focus within that reuse it.
 */
export function useSetupChecklist(projectId: string) {
  const api = useApi();
  return useQuery({
    queryKey: ["setup", projectId],
    staleTime: 5 * 60_000,
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/setup", { params: { path: { projectId } } })),
  });
}

export function useProjects() {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["projects"],
    queryFn: async () => unwrap(await api.GET("/api/projects")),
  });
}

/**
 * The board's tickets with their card status (AI-28: Board v2). Polled; a card with a run in
 * flight keeps it at 5 s even while Andy is idle, so the elapsed time and the run's end show up.
 */
export function useBoard(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll<{ summary: { run: Pick<Run, "status"> | null } }[]>("live", (tickets) =>
      tickets.some((t) => t.summary.run && isActiveRun(t.summary.run)),
    ),
    queryKey: ["board", projectId],
    queryFn: async () =>
      unwrap(await api.GET("/api/projects/{projectId}/board", { params: { path: { projectId } } })),
  });
}

/**
 * What each in-review PR waits on (AI-549), apart from the board's own read: session PRs are
 * judged on the code host, cached two minutes on the server.
 */
export function usePrWaits(projectId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    enabled,
    queryKey: ["pr-waits", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/pr-waits", { params: { path: { projectId } } }),
      ),
  });
}

/** What each ticket of an epic waits on and its merge queue place (AI-861), for the cards. */
export function useEpicWaits(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["epic-waits", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/epic-waits", { params: { path: { projectId } } }),
      ),
  });
}

export function useTickets(projectId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["tickets", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets", { params: { path: { projectId } } }),
      ),
  });
}

/**
 * The command palette's tickets (AI-370): every listed project's tickets, read only while the
 * palette is open and shared with `useTickets`' cache. Archived tickets are left out.
 */
export function usePaletteTickets(projectIds: readonly string[], enabled: boolean) {
  const api = useApi();
  return useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: ["tickets", projectId],
      enabled,
      queryFn: async () =>
        unwrap(
          await api.GET("/api/projects/{projectId}/tickets", { params: { path: { projectId } } }),
        ),
    })),
    combine: (results) => ({
      tickets: results.flatMap((r) => (r.data ?? []).filter((t) => !t.archived)),
      pending: results.some((r) => r.isPending && r.fetchStatus !== "idle"),
    }),
  });
}

export type TicketPath = { projectId: string; ticketId: string };

/** A project's milestones in roadmap order (ADR-0131, AI-304); slow, as they change by hand. */
export function useMilestones(projectId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    enabled,
    queryKey: ["milestones", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/milestones", { params: { path: { projectId } } }),
      ),
  });
}

/** The owner's status change (not reviewed, approved, parked), logged as a config change. */
export function useSetMilestoneStatus(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({ milestoneId, status }: { milestoneId: string; status: MilestoneStatus }) =>
      unwrap(
        await api.PATCH("/api/projects/{projectId}/milestones/{milestoneId}", {
          params: { path: { projectId, milestoneId } },
          body: { status },
        }),
      ),
    // AI-546: an approved milestone may now be current: auto-plan drafts what it lacks.
    (queryClient, { status }) => {
      if (status === "approved") kickAutoPlan(api, queryClient, projectId);
    },
  );
}

/** AI-783: marks a milestone done by hand (or unmarks it); auto-plan skips a done one. */
export function useSetMilestoneDone(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({ milestoneId, markedDone }: { milestoneId: string; markedDone: boolean }) =>
      unwrap(
        await api.PATCH("/api/projects/{projectId}/milestones/{milestoneId}", {
          params: { path: { projectId, milestoneId } },
          body: { markedDone },
        }),
      ),
  );
}

/** Writes or removes (`null`) a milestone's case (ADR-0149); logged like any milestone change. */
export function useSetMilestoneCase(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({ milestoneId, case: kase }: { milestoneId: string; case: MilestoneCase | null }) =>
      unwrap(
        await api.PATCH("/api/projects/{projectId}/milestones/{milestoneId}", {
          params: { path: { projectId, milestoneId } },
          body: { case: kase },
        }),
      ),
  );
}

/**
 * Saves a milestone reorder (AI-324): the `order` writes `milestoneReorder` planned, one PATCH
 * each in turn, so each is a logged, revertable config change the API refuses for anyone but the
 * owner. A renumber is several writes: if one fails, the earlier ones stay (ties sort by name).
 * So whether it succeeds or fails, every query refetches before the mutation settles, and the
 * screen then shows what the server holds.
 */
export function useReorderMilestones(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (writes: { id: string; order: number }[]) => {
      for (const w of writes) {
        unwrap(
          await api.PATCH("/api/projects/{projectId}/milestones/{milestoneId}", {
            params: { path: { projectId, milestoneId: w.id } },
            body: { order: w.order, reason: "Reordered on the roadmap" },
          }),
        );
      }
    },
    onSettled: () => queryClient.invalidateQueries(),
  });
}

/** Attaches a top-level epic to a milestone, or detaches it (null); logged as a config change. */
export function useSetEpicMilestone(path: TicketPath) {
  const api = useApi();
  return useWrite(async (milestoneId: string | null) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/tickets/{ticketId}/milestone", {
        params: { path },
        body: { milestoneId },
      }),
    ),
  );
}

/**
 * New epic created, but attaching it to the milestone was refused: the epic exists with no
 * milestone, so the page clears its title rather than offer a retry that would create a second.
 */
export class EpicAttachError extends ApiError {
  constructor(
    readonly epicKey: string,
    status: number,
    why: string,
  ) {
    super(
      status,
      `${epicKey} was created with no milestone: ${why}. Pick its milestone on its panel.`,
    );
    this.name = "EpicAttachError";
  }
}

/**
 * The milestone page's New epic (AI-405): creates an epic, then attaches it to the milestone,
 * as MCP does with `create_ticket` and `set_epic_milestone`. Attaching is the owner's logged
 * milestone write (ADR-0131), so it stays its own call; if it is refused, the epic exists with no
 * milestone, every query refetches so it shows, and the error is an `EpicAttachError`.
 */
export type NewEpicInput = { title: string; milestoneId: string | null; outcome?: string };

export function useCreateEpicInMilestone(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useWrite(async (input: NewEpicInput) => {
    const { title, milestoneId, outcome } = input;
    const epic = unwrap(
      await api.POST("/api/projects/{projectId}/tickets", {
        params: { path: { projectId } },
        body: { title, type: "epic", ...(outcome ? { outcome } : {}) },
      }),
    );
    // The New dialog (AI-682) may create one with no milestone yet.
    if (milestoneId === null) return epic;
    try {
      return unwrap(
        await api.PUT("/api/projects/{projectId}/tickets/{ticketId}/milestone", {
          params: { path: { projectId, ticketId: epic.id } },
          body: { milestoneId },
        }),
      );
    } catch (e) {
      void queryClient.invalidateQueries();
      throw new EpicAttachError(
        epic.key,
        e instanceof ApiError ? e.status : 500,
        e instanceof ApiError ? e.message : "attaching it failed",
      );
    }
  });
}

export const isActiveRun = (run: Pick<Run, "status">) =>
  run.status === "queued" || run.status === "running";

/** For `useLivePoll`: a list with a run queued or running keeps polling at 5 s. */
export const hasActiveRun = (runs: readonly Pick<Run, "status">[]) => runs.some(isActiveRun);

/**
 * The ticket's agent runs, newest first. When a run it saw in flight finishes, everything is
 * refetched, so the agent's comment, questions and ticket changes show up.
 */
export function useRuns(path: TicketPath) {
  const api = useApi();
  const queryClient = useQueryClient();
  const query = useQuery({
    ...useLivePoll("live", hasActiveRun),
    queryKey: ["runs", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/runs", { params: { path } }),
      ),
  });

  const active = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!query.data) return;
    const finished = query.data.some((r) => active.current.has(r.id) && !isActiveRun(r));
    active.current = new Set(query.data.filter(isActiveRun).map((r) => r.id));
    if (finished) void queryClient.invalidateQueries();
  }, [query.data, queryClient]);

  return query;
}

export function useNeedsYou() {
  const api = useApi();
  return useQuery({
    ...useLivePoll("live"),
    queryKey: ["needs-you"],
    queryFn: async () => unwrap(await api.GET("/api/needs-you")),
  });
}

/**
 * A mutation that refetches everything on success, so the board, detail and inbox agree.
 * `applied` patches the cache first, so a screen can change before the refetch lands. The refetch
 * is not awaited (AI-898): the button frees when the server answers. `refetch: false` leaves it to
 * the caller, who batches several writes into one refetch. `awaitRefetch` keeps the wait for
 * callers that drop an optimistic overlay when the write resolves (board drag).
 */
export function useWrite<V, R>(
  fn: (vars: V) => Promise<R>,
  applied?: (queryClient: QueryClient, vars: V) => void,
  mutationKey?: readonly unknown[],
  { refetch = true, awaitRefetch = false }: { refetch?: boolean; awaitRefetch?: boolean } = {},
) {
  const queryClient = useQueryClient();
  return useMutation({
    // Cast: React Query reads an undefined key as none; only its types refuse undefined.
    mutationKey: mutationKey as readonly unknown[],
    mutationFn: fn,
    onSuccess: (_data, vars) => {
      applied?.(queryClient, vars);
      if (!refetch) return;
      const refetched = queryClient.invalidateQueries();
      // Board drags drop their optimistic card when the write resolves, so they wait (AI-898).
      return awaitRefetch ? refetched : void refetched;
    },
  });
}

/**
 * Start bump (AI-518): starts an alert group's bump ticket by hand, in its project's Up next.
 * The inbox refetches, so the row then links the ticket.
 */
export function useStartBump(projectId: string) {
  const api = useApi();
  return useWrite(async (groupId: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/dependency-bumps", {
        params: { path: { projectId } },
        body: { groupId },
      }),
    ),
  );
}

/**
 * Run now (AI-591): starts this week's weekly review of `type` (not security); a refusal says
 * why (already ran this week, running, switch off).
 */
export function useRunSystemReview(projectId: string, type: WeeklyReviewType) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/system-reviews/{type}/run", {
        params: { path: { projectId, type } },
      }),
    ),
  );
}

/**
 * Andy's Merge (AI-388, ADR-0157): puts the PR in its repo's merge queue with his click as the
 * owner's approval. Answers merged, queued with its place, or waiting with every reason.
 */
export function useMergePr(projectId: string) {
  const api = useApi();
  return useWrite(async (body: { repo: string; number: number }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/merges", {
        params: { path: { projectId } },
        body,
      }),
    ),
  );
}

/** Andy's clear of a quota idle (AI-74): discards the reading holding dispatch at the reserve. */
export function useClearQuotaIdle() {
  const api = useApi();
  return useWrite(async () => unwrap(await api.POST("/api/quota/clear")));
}

/** A new ticket: a title is enough (ADR-0058); refine fills the rest. Same call as MCP `create_ticket`. */
export type NewTicketInput = {
  projectId: string;
  title: string;
  body?: string;
  parentId?: string | null;
  /** Skip Ideas: lands in Up next, where refine starts (ADR-0075). */
  upNext?: boolean;
  /** AI-1150: marked Urgent as it is made (owner only). */
  urgent?: boolean;
};

/**
 * Sorts a description into ticket, epic or milestone (AI-916: the New dialog's first step). One
 * chat turn; creates nothing, so no reads go stale.
 */
export function useSortNewWork() {
  const api = useApi();
  return useMutation({
    mutationFn: async ({
      projectId,
      text,
    }: {
      projectId: string;
      text: string;
    }): Promise<NewWorkSort> =>
      unwrap(
        await api.POST("/api/projects/{projectId}/new/sort", {
          params: { path: { projectId } },
          body: { text },
        }),
      ),
  });
}

/** Creates a ticket in any project (AI-632: the shell's New dialog). */
export function useCreateTicket() {
  const api = useApi();
  return useWrite(async ({ projectId, ...body }: NewTicketInput) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets", {
        params: { path: { projectId } },
        body,
      }),
    ),
  );
}

/** Sets a ticket's place in its lane (ADR-0058: order is priority); `rank` from `planDrop`. */
export function useRankTicket(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({ ticketId, rank }: { ticketId: string; rank: string }) =>
      unwrap(
        await api.PATCH("/api/projects/{projectId}/tickets/{ticketId}", {
          params: { path: { projectId, ticketId } },
          body: { rank },
        }),
      ),
    undefined,
    undefined,
    { awaitRefetch: true },
  );
}

/** Quick add: a title alone; refine drafts the rest (ADR-0058). */
export function useQuickAdd(projectId: string) {
  const api = useApi();
  return useWrite(async (title: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets", {
        params: { path: { projectId } },
        body: { title },
      }),
    ),
  );
}

/** Key of answers in flight on one ticket, so its inbox card can lock while any runs. */
export const answerKey = (ticketId: string) => ["answer", ticketId] as const;

/** An answered question leaves the inbox (and the header count) as soon as the API confirms it. */
export function useAnswerQuestion(ticketId?: string, opts?: { refetch?: boolean }) {
  const api = useApi();
  return useWrite(
    async ({
      questionId,
      answer,
      siblings,
    }: {
      questionId: string;
      answer: string;
      /** AI-1055: the merged sibling question ids shown with it, answered with it. */
      siblings?: string[];
    }) =>
      unwrap(
        await api.POST("/api/questions/{questionId}/answer", {
          params: { path: { questionId } },
          body: siblings?.length ? { answer, siblings } : { answer },
        }),
      ),
    (queryClient, { questionId, siblings }) =>
      queryClient.setQueryData<NeedsYou>(
        ["needs-you"],
        (data) => data && withoutQuestion(data, questionId, (siblings?.length ?? 0) > 0),
      ),
    ticketId ? answerKey(ticketId) : undefined,
    opts,
  );
}

/** One agent task, polled while it is in flight. A 404 is final: no retries. */
export function useRun(projectId: string, runId: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("live", isActiveRun),
    queryKey: ["run", projectId, runId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/runs/{runId}", {
          params: { path: { projectId, runId } },
        }),
      ),
    retry: (count, err) => !(err instanceof ApiError && err.status === 404) && count < 3,
  });
}

/**
 * The queued line when a start found no free agent task slot (AI-899, ADR-0298: the API answers
 * 202 and dispatch starts it first when a slot frees); null when it started.
 */
export function queuedMessage(data: unknown): string | null {
  if (data && typeof data === "object" && "queued" in data) {
    const q = (data as { queued: { message?: unknown } | null }).queued;
    return q && typeof q.message === "string" ? q.message : null;
  }
  return null;
}

export function useStartRun(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: { step: "refine" | "build" }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/runs", {
        params: { path },
        body,
      }),
    ),
  );
}

/** "Have the platform fix it" (AI-952): files or reuses the platform fix and starts its build. */
export function useFixPlatform(path: TicketPath) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/platform-fix", {
        params: { path },
      }),
    ),
  );
}

type ConfigChangesQuery = { projectId?: string | undefined; status?: "pending" | "routed" };

/** Pending config changes from review findings and agent tasks (ADR-0097, AI-459), of one project when given. */
export function useConfigChanges(projectId?: string) {
  const api = useApi();
  return useQuery({
    // AI-897: polled at 5 s while an accepted change's PR opens in the background.
    ...useLivePoll("slow", (data: { status: string; prOpening: ConfigPrOpening }[]) =>
      data.some((c) => prOpeningState(c, new Date()) === "opening"),
    ),
    queryKey: ["config-changes", projectId ?? null],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/config-changes", {
          params: { query: { projectId } as Wire<ConfigChangesQuery> },
        }),
      ),
  });
}

type ConfigPrOpening = Parameters<typeof prOpeningState>[0]["prOpening"];

/** One config change (AI-897): after an accept, until its background PR opened or failed. */
export function useConfigChange(id: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll(
      "slow",
      (c: { status: string; prOpening: ConfigPrOpening }) =>
        prOpeningState(c, new Date()) === "opening",
    ),
    queryKey: ["config-changes", "one", id],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/config-changes/{changeId}", { params: { path: { changeId: id } } }),
      ),
  });
}

/** Proposals filed as platform-feedback tickets (AI-567), latest 50, of one project when given. */
export function useRoutedConfigChanges(projectId?: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["config-changes", "routed", projectId ?? null],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/config-changes", {
          params: { query: { projectId, status: "routed" } as Wire<ConfigChangesQuery> },
        }),
      ),
  });
}

/** Andy's switch of a proposal's scope (AI-567): platform files its ticket now. */
export function useSetConfigChangeScope() {
  const api = useApi();
  return useWrite(async ({ id, scope }: { id: string; scope: "project" | "platform" }) =>
    unwrap(
      await api.POST("/api/config-changes/{changeId}/scope", {
        params: { path: { changeId: id } },
        body: { scope },
      }),
    ),
  );
}

/** Checks a project's review findings and agent tasks for repeats; writes pending proposals only. */
export function useSweepConfigProposals() {
  const api = useApi();
  return useWrite(async (projectId: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/config-proposals/sweep", {
        params: { path: { projectId } },
      }),
    ),
  );
}

/** Andy's accept or reject of pending config changes (AI-540: an accept opens the App's PR). */
export function useDecideConfigChange() {
  const api = useApi();
  // AI-540: one change or a file's group; an accept answers the App's PR (`pullRequest`).
  return useWrite(async ({ ids, decision }: { ids: string[]; decision: "accept" | "reject" }) =>
    unwrap(await api.POST("/api/config-changes/decide", { body: { ids, decision } })),
  );
}

/** A project's Autopilot (AI-717): its switch, the last day's count and its log, newest first. */
export function useAutopilot(projectId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    enabled,
    queryKey: ["autopilot", projectId],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/autopilot", { params: { path: { projectId } } }),
      ),
  });
}

/** Andy's Undo of one Autopilot action: the item waits for him again. */
export function useUndoAutopilotAction(projectId: string) {
  const api = useApi();
  return useWrite(async (actionId: string) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/autopilot/actions/{actionId}/undo", {
        params: { path: { projectId, actionId } },
      }),
    ),
  );
}

/**
 * What a Do all covers: one routine group, every group in one inbox section (AI-1222), or every
 * section of the inbox (AI-1223).
 */
export type DoAllScope = { cluster: DoAllCluster } | { section: DoAllSection } | { inbox: true };

/**
 * Do all's rows on a routine Needs-you group (AI-925) or an inbox section (AI-1222), read when its
 * dialog opens: nothing runs. Not polled: the list Andy confirms stays the list he saw.
 */
export function useDoAllPreview(scope: DoAllScope | null, projectId: string | null) {
  const api = useApi();
  return useQuery({
    enabled: scope !== null,
    queryKey: ["do-all", scope, projectId],
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      if (!scope) throw new Error("no group picked");
      return unwrap(
        await api.POST("/api/needs-you/do-all/preview", { body: { ...scope, projectId } }),
      );
    },
  });
}

/** Runs Do all on the rows the preview showed; one result per row. */
export function useDoAllRun() {
  const api = useApi();
  return useWrite(
    async (
      vars: DoAllScope & {
        projectId: string | null;
        ids: string[];
        pins?: Record<string, string>;
        clusters?: Record<string, DoAllCluster>;
      },
    ) => unwrap(await api.POST("/api/needs-you/do-all/run", { body: vars })),
  );
}

/** Undo of one Do all row: its Autopilot log entry, in the row's own project. */
export function useUndoDoAll() {
  const api = useApi();
  return useWrite(async (vars: { projectId: string; actionId: string }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/autopilot/actions/{actionId}/undo", {
        params: { path: vars },
      }),
    ),
  );
}
