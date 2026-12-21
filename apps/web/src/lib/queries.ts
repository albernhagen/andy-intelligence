import { useEffect, useRef } from "react";
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  AutoMerge,
  MergeMode,
  NewWorkSort,
  MilestoneCase,
  MilestoneStatus,
  DeployKind,
  EnvironmentPolicy,
  ProjectAutonomy,
  Run,
  Size,
  Stage,
  TicketOverrides,
  TicketType,
  Worker,
  WorkerChoice,
  WeeklyReviewSwitches,
  WeeklyReviewType,
} from "@andy/contracts";
import {
  DEFAULT_SIZE_TIERS,
  RoutingConfig,
  prOpeningState,
  type DoAllCluster,
} from "@andy/contracts";
import { ApiError, unwrap, useApi } from "./api";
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

type TicketPath = { projectId: string; ticketId: string };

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

export const ticketQueryKey = (projectId: string, ref: string) => ["ticket", projectId, ref];

/** A ticket by key (`AI-2`, readable links) or by id (older links). */
export function useTicketByRef(projectId: string, ref: string) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("live"),
    queryKey: ticketQueryKey(projectId, ref),
    queryFn: async () =>
      isTicketKey(ref)
        ? unwrap(await api.GET("/api/tickets/{key}", { params: { path: { key: ref } } }))
        : unwrap(
            await api.GET("/api/projects/{projectId}/tickets/{ticketId}", {
              params: { path: { projectId, ticketId: ref } },
            }),
          ),
  });
}

export const isTicketKey = (ref: string) => /^[A-Z][A-Z0-9]{0,9}-\d+$/.test(ref);

export function useReadiness(path: TicketPath) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("live"),
    queryKey: ["readiness", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/readiness", {
          params: { path },
        }),
      ),
  });
}

export function useEvents(path: TicketPath) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("live"),
    queryKey: ["events", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/events", { params: { path } }),
      ),
  });
}

export function useTicketQuestions(path: TicketPath) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("live"),
    queryKey: ["questions", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/questions", {
          params: { path },
        }),
      ),
  });
}

export function useWorker(path: TicketPath) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["worker", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/worker", { params: { path } }),
      ),
  });
}

/** Its build worker, tier and route, and the layer that set each (AI-282: M9). */
export function useTicketRouting(path: TicketPath) {
  const api = useApi();
  return useQuery({
    ...useLivePoll("slow"),
    queryKey: ["ticket-routing", path],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/projects/{projectId}/tickets/{ticketId}/routing", { params: { path } }),
      ),
  });
}

export function useSetWorker(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: { worker: WorkerChoice | null }) =>
    unwrap(
      await api.PUT("/api/projects/{projectId}/tickets/{ticketId}/worker", {
        params: { path },
        body,
      }),
    ),
  );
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
    mutationKey,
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
  reason?: string;
};

/** Saves global (`projectId` null) or one project's routing; refusals carry the API's details. */
export function useSaveRouting(projectId: string | null) {
  const api = useApi();
  return useWrite(async (body: RoutingSaveBody) =>
    projectId === null
      ? unwrap(await api.PUT("/api/routing", { body }))
      : unwrap(
          await api.PUT("/api/projects/{projectId}/routing", {
            params: { path: { projectId } },
            body,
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
      paused?: boolean;
      milestonesInOrder?: boolean;
      autoBuildMaxSize?: Size | null;
      defaultWorker?: Worker;
      emailNotifications?: boolean;
      environments?: EnvironmentPolicy;
      deployKind?: DeployKind;
      checkCommands?: string[];
      e2eCommand?: string;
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

export type TicketInput = {
  type: TicketType | null;
  title: string;
  body: string;
  acceptanceCriteria: string[];
  assumptions: string[];
  size: Size | null;
  sizeReason: string | null;
  outOfScope: string[];
  touches: string[];
  overrides: TicketOverrides;
};

/** A new ticket: a title is enough (ADR-0058); refine fills the rest. Same call as MCP `create_ticket`. */
export type NewTicketInput = {
  projectId: string;
  title: string;
  body?: string;
  parentId?: string | null;
  /** Skip Ideas: lands in Up next, where refine starts (ADR-0075). */
  upNext?: boolean;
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

/** One in-place edit: only the changed fields, plus the `updatedAt` it was read at (409 if stale). */
export type TicketPatch = Partial<
  TicketInput & {
    parentId: string | null;
    blockedBy: string[];
    outcome: string | null;
    needsCheck: boolean;
    postDeployCriteria: string[];
  }
> & {
  ifUpdatedAt: string;
};

export function useUpdateTicket(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: TicketPatch) =>
    unwrap(
      await api.PATCH("/api/projects/{projectId}/tickets/{ticketId}", { params: { path }, body }),
    ),
  );
}

export function useMoveTicket(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: { to: Stage; force: boolean; reason: string | null }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/stage", {
        params: { path },
        body,
      }),
    ),
  );
}

export function useCancelTicket(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: { reason: string | null }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/cancel", {
        params: { path },
        body,
      }),
    ),
  );
}

/** An `epic_sync` flag's button (AI-865): the epic's stage recomputed from its tickets. */
export function useRecomputeEpicStage(path: TicketPath) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/recompute-stage", {
        params: { path },
      }),
    ),
  );
}

/** A `fix_cap` flag's button (AI-866): closes the PR and starts one fresh build from main. */
export function useFreshBuild(path: TicketPath) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/fresh-build", {
        params: { path },
      }),
    ),
  );
}

export function useArchiveTicket(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: { archived: boolean }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/archive", {
        params: { path },
        body,
      }),
    ),
  );
}

/** Board drag-and-drop: one mutation for every card, so the ticket id comes with each call. */
export function useBoardMove(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({ ticketId, ...body }: { ticketId: string; to: Stage; force: boolean }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/stage", {
          params: { path: { projectId, ticketId } },
          body: { ...body, reason: null },
        }),
      ),
    undefined,
    undefined,
    { awaitRefetch: true },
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

/** Moves a ticket between Ideas and Up next, or reorders Up next (ADR-0075). */
export function useSetUpNext(projectId: string) {
  const api = useApi();
  return useWrite(
    async ({
      ticketId,
      upNext,
      rank,
    }: {
      ticketId: string;
      upNext: boolean;
      rank?: string | null;
    }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/up-next", {
          params: { path: { projectId, ticketId } },
          body: { upNext, rank: rank ?? null },
        }),
      ),
    undefined,
    undefined,
    { awaitRefetch: true },
  );
}

/** Moves several Ideas to Up next at once, in this order (AI-999); skips come back with why. */
export function useSetUpNextMany(projectId: string) {
  const api = useApi();
  return useWrite(async (ticketIds: string[]) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/up-next", {
        params: { path: { projectId } },
        body: { ticketIds },
      }),
    ),
  );
}

/** Turns one of refine's assumptions into an open question (ADR-0075). */
export function usePromoteAssumption(path: TicketPath) {
  const api = useApi();
  return useWrite(async (assumptionId: string) =>
    unwrap(
      await api.POST(
        "/api/projects/{projectId}/tickets/{ticketId}/assumptions/{assumptionId}/promote",
        { params: { path: { ...path, assumptionId } } },
      ),
    ),
  );
}

/** Andy lets a held gap stand as an assumption (AI-75); the ticket is re-checked for Ready. */
export function useAcceptAssumption(path: TicketPath) {
  const api = useApi();
  return useWrite(async (assumptionId: string) =>
    unwrap(
      await api.POST(
        "/api/projects/{projectId}/tickets/{ticketId}/assumptions/{assumptionId}/accept",
        { params: { path: { ...path, assumptionId } } },
      ),
    ),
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

export function useAddComment(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: { body: string }) =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/comments", {
        params: { path },
        body,
      }),
    ),
  );
}

export function useAskQuestion(path: TicketPath) {
  const api = useApi();
  return useWrite(
    async (body: { text: string; options: string[]; suggestedAnswer: string | null }) =>
      unwrap(
        await api.POST("/api/projects/{projectId}/tickets/{ticketId}/questions", {
          params: { path },
          body,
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
    async ({ questionId, answer }: { questionId: string; answer: string }) =>
      unwrap(
        await api.POST("/api/questions/{questionId}/answer", {
          params: { path: { questionId } },
          body: { answer },
        }),
      ),
    (queryClient, { questionId }) =>
      queryClient.setQueryData<NeedsYou>(
        ["needs-you"],
        (data) => data && withoutQuestion(data, questionId),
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

/** GitHub App connection and installed repos (ADR-0043). Errors when GitHub isn't configured. */
export function useGitHub() {
  const api = useApi();
  return useQuery({
    queryKey: ["github"],
    queryFn: async () => unwrap(await api.GET("/api/github")),
    retry: false,
  });
}

/**
 * Add project's repo picker (AI-562): repos the GitHub App can see, with their project and
 * suggested name and key. Read when the form opens and on Refresh, never polled.
 */
export function useRepoChoices() {
  const api = useApi();
  return useQuery({
    queryKey: ["github", "repos"],
    queryFn: async () => unwrap(await api.GET("/api/github/repos")),
    retry: false,
  });
}

export function useConnectGitHub() {
  const api = useApi();
  return useWrite(async (code: string) =>
    unwrap(await api.POST("/api/github/connect", { body: { code } })),
  );
}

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
      unwrap(await api.GET("/api/config-changes", { params: { query: { projectId } } })),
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
          params: { query: { projectId, status: "routed" } },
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
 * Do all's rows on a routine Needs-you group (AI-925), read when its dialog opens: nothing runs.
 * Not polled: the list Andy confirms stays the list he saw.
 */
export function useDoAllPreview(cluster: DoAllCluster | null, projectId: string | null) {
  const api = useApi();
  return useQuery({
    enabled: cluster !== null,
    queryKey: ["do-all", cluster, projectId],
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      if (!cluster) throw new Error("no group picked");
      return unwrap(
        await api.POST("/api/needs-you/do-all/preview", { body: { cluster, projectId } }),
      );
    },
  });
}

/** Runs Do all on the rows the preview showed; one result per row. */
export function useDoAllRun() {
  const api = useApi();
  return useWrite(
    async (vars: { cluster: DoAllCluster; projectId: string | null; ids: string[] }) =>
      unwrap(await api.POST("/api/needs-you/do-all/run", { body: vars })),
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
    onSuccess: (data) => queryClient.setQueryData(["baseline", projectId], data),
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

/** Most ideas one `POST …/up-next` call takes; Board → Ideas sends bigger picks in parts. */
export const IDEA_BATCH_MAX = 50;

/**
 * Board → Ideas (AI-1081): Drop cancels each idea with one reason for its history; Undo moves
 * each back to Backlog, where it lands in Ideas. One refetch after the batch. Resolves with the
 * ids that failed, so the view can say which and keep them listed.
 */
export function useIdeaStageWrites(projectId: string) {
  const api = useApi();
  const queryClient = useQueryClient();
  const each = async (ids: readonly string[], write: (ticketId: string) => Promise<unknown>) => {
    const failed: string[] = [];
    for (const ticketId of ids) {
      try {
        await write(ticketId);
      } catch {
        failed.push(ticketId);
      }
    }
    void queryClient.invalidateQueries();
    return failed;
  };
  return {
    drop: (ids: readonly string[]) =>
      each(ids, async (ticketId) =>
        unwrap(
          await api.POST("/api/projects/{projectId}/tickets/{ticketId}/cancel", {
            params: { path: { projectId, ticketId } },
            body: { reason: "Dropped in ideas review" },
          }),
        ),
      ),
    restore: (ids: readonly string[]) =>
      each(ids, async (ticketId) =>
        unwrap(
          await api.POST("/api/projects/{projectId}/tickets/{ticketId}/stage", {
            params: { path: { projectId, ticketId } },
            body: { to: "backlog", force: false, reason: "Undo: dropped in ideas review" },
          }),
        ),
      ),
    /** Undo of Move to Up next: back to Ideas. */
    leaveUpNext: (ids: readonly string[]) =>
      each(ids, async (ticketId) =>
        unwrap(
          await api.POST("/api/projects/{projectId}/tickets/{ticketId}/up-next", {
            params: { path: { projectId, ticketId } },
            body: { upNext: false, rank: null },
          }),
        ),
      ),
  };
}
