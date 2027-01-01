import { useQuery } from "@tanstack/react-query";
import type {
  LiveCheck,
  WebFinding,
  Size,
  Stage,
  Ticket,
  TicketOverrides,
  TicketType,
  WorkerChoice,
} from "@andy/contracts";
import { unwrap, useApi, type Wire } from "./api";
import { useLivePoll } from "./live";
import { type TicketPath, useWrite } from "./queries";

/**
 * One ticket's reads (by key or id, readiness, events, questions, worker, routing) and its
 * in-place edits. Split from `queries.ts` (AI-1099).
 */

/** A ticket's path params for the per-ticket routes. */
export const pathOf = (t: Ticket): TicketPath => ({ projectId: t.projectId, ticketId: t.id });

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

/** One in-place edit: only the changed fields, plus the `updatedAt` it was read at (409 if stale). */
export type TicketPatch = Partial<
  TicketInput & {
    parentId: string | null;
    blockedBy: string[];
    outcome: string | null;
    needsCheck: boolean;
    urgent: boolean;
    sourceTicketId: string | null;
    postDeployCriteria: string[];
    liveCheck: LiveCheck | null;
    webFindings: WebFinding[] | null;
  }
> & {
  ifUpdatedAt: string;
};

export function useUpdateTicket(path: TicketPath) {
  const api = useApi();
  return useWrite(async (body: TicketPatch) =>
    unwrap(
      await api.PATCH("/api/projects/{projectId}/tickets/{ticketId}", {
        params: { path },
        body: body as Wire<TicketPatch>,
      }),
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

/** A `tolerance_lowered` row's button (AI-1069): the Tolerance set back, the row cleared. */
export function useRestoreTolerance(path: TicketPath) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/restore-tolerance", {
        params: { path },
      }),
    ),
  );
}

/** A `sync_cap` or `sync_stopped` flag's button (AI-658, AI-1529): one more update from main on the PR. */
export function useUpdateStart(path: TicketPath) {
  const api = useApi();
  return useWrite(async () =>
    unwrap(
      await api.POST("/api/projects/{projectId}/tickets/{ticketId}/update-start", {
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
