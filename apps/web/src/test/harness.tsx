import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import type { InMemoryChatModel, InMemoryWatchdogQueue } from "@andy/contracts";
import {
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryAutopilotLog,
  InMemoryDeploymentStore,
  InMemoryReleaseRequestStore,
  InMemoryEpicBreakdownStore,
  InMemoryImproveRunStore,
  InMemoryMilestoneStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  InMemorySpendCapsStore,
  InMemoryModelCatalogStore,
  InMemoryTaskEvalStore,
  InMemoryProjectLogoStore,
  InMemoryCatchUpLedger,
  InMemoryBaselineConfigStore,
  InMemoryReleaseNoteStore,
  InMemoryDigestSummaryStore,
  InMemoryReviewFindingSource,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTicketCostStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { TicketCosts, TicketService, recordCostsOnRunEnd } from "@andy/domain";
import { createApp, ownerOnlyAccess } from "@andy/api/app";
import { ApiContext, createApi } from "@/lib/api";
import { makeQueryClient } from "@/lib/query-client";
import { makeRouter } from "@/router";

/** Now the default wait for every `findBy*` (`setup.ts`); kept for tests that name it. */
export { PAGE_LOAD } from "./timeouts";

/**
 * Renders the UI against the real API running in-process (createApp + in-memory tracker), so
 * every UI test also exercises the API contract, auth middleware and domain rules.
 */
export function renderApp(
  path = "/",
  opts: {
    githubConnected?: boolean;
    /** Runs before each API request reaches the app; a test can hold one here. */
    beforeFetch?: ((request: Request) => Promise<void>) | undefined;
    /** Needs-you email (AI-77); absent: not configured. */
    email?: Parameters<typeof createApp>[0]["email"] | undefined;
    /** AI-479: the Resend key is set but malformed. */
    emailKeyInvalid?: boolean | undefined;
    /** AI-792: phone notifications; absent: not configured. */
    push?: Parameters<typeof createApp>[0]["push"] | undefined;
    /** A tracker to use instead of a fresh one (e.g. one that reports epics' milestones). */
    tracker?: InMemoryWorkTracker;
    /** A component to render alone, against the same API, instead of the router. */
    ui?: React.ReactElement;
    /** AI-421: a chat model (with a spend ledger) for the chats; absent: chat is off. */
    chatModel?: InMemoryChatModel | undefined;
    /** AI-894: a task queue, so decided work is queued; `deliverQueued` runs what it holds. */
    watchdogQueue?: InMemoryWatchdogQueue;
  } = {},
) {
  const tracker = opts.tracker ?? new InMemoryWorkTracker();
  const milestones = new InMemoryMilestoneStore();
  const epicBreakdowns = new InMemoryEpicBreakdownStore();
  const runs = new InMemoryRunStore();
  const ticketCosts = new InMemoryTicketCostStore();
  const quota = new InMemoryQuotaStore();
  // AI-1118: these tests decide Inbox proposals, which the sweep made before AI-1118.
  const configChanges = new InMemoryConfigChangeStore({ pendingInsteadOfImprove: true });
  const autopilotLog = new InMemoryAutopilotLog();
  const baselineConfigs = new InMemoryBaselineConfigStore();
  const deployments = new InMemoryDeploymentStore();
  const releaseRequests = new InMemoryReleaseRequestStore();
  const routing = new InMemoryRoutingConfigStore();
  const spendCapsStore = new InMemorySpendCapsStore();
  const modelCatalogStore = new InMemoryModelCatalogStore();
  const taskEvals = new InMemoryTaskEvalStore();
  const improveRuns = new InMemoryImproveRunStore();
  const projectLogos = new InMemoryProjectLogoStore();
  const releaseNotes = new InMemoryReleaseNoteStore();
  const digestSummaries = new InMemoryDigestSummaryStore();
  const reviewFindings = new InMemoryReviewFindingSource();
  // GitHub fakes (ADR-0043): one installed repo; any manifest code "connects" this App.
  const connections = new InMemoryCodeHostConnectionStore();
  const codeHost = new InMemoryCodeHost([
    {
      fullName: "albernhagen/andy-intelligence",
      defaultBranch: "main",
      private: false,
      url: "https://github.com/albernhagen/andy-intelligence",
    },
  ]);
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier: {
      async verify(token) {
        if (token !== "andy-token") throw new Error("bad token");
        return { uid: "andy", email: "andy@example.com", emailVerified: true };
      },
    },
    allowedEmails: new Set(["andy@example.com"]),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    ticketCosts,
    quota,
    configChanges,
    deployments,
    releaseRequests,
    milestones,
    epicBreakdowns,
    releaseNotes,
    digestSummaries,
    reviewFindings,
    routing,
    spendCapsStore,
    modelCatalogStore,
    taskEvals,
    improveRuns,
    projectLogos,
    catchUps: new InMemoryCatchUpLedger(),
    push: opts.push,
    autopilotLog,
    baselineConfigs,
    ...(opts.chatModel
      ? { chatModel: opts.chatModel, spendLedger: new InMemorySpendLedger() }
      : {}),
    ...(opts.watchdogQueue
      ? {
          watchdog: {
            queue: opts.watchdogQueue,
            publicUrl: "http://localhost",
            invokerEmail: "tasks-invoker@test",
            verifyInvokerToken: async (jwt: string) => {
              if (jwt !== "invoker") throw new Error("bad token");
            },
          },
        }
      : {}),
    email: opts.email,
    emailKeyInvalid: opts.emailKeyInvalid,
    github: {
      publicUrl: "http://localhost",
      connections,
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => codeHost,
      exchangeCode: async () => ({
        appId: "42",
        slug: "andy-intelligence",
        clientId: "Iv23x",
        owner: "albernhagen",
        privateKey: "PEM",
        webhookSecret: "whs",
      }),
    },
  });
  if (opts.githubConnected) {
    // The in-memory save settles before the first request is made.
    void connections.save({
      appId: "42",
      slug: "andy-intelligence",
      clientId: "Iv23x",
      owner: "albernhagen",
      privateKey: "PEM",
      webhookSecret: "whs",
      connectedAt: "2026-11-03T00:00:00.000Z",
    });
  }
  const api = createApi({
    baseUrl: "http://localhost",
    getToken: async () => "andy-token",
    fetch: async (request) => {
      await opts.beforeFetch?.(request);
      return app.fetch(request);
    },
  });
  const queryClient = makeQueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = makeRouter(createMemoryHistory({ initialEntries: [path] }));
  // No timer tick between keystrokes and clicks: under load each tick waits behind every other
  // test worker, and the UI under test doesn't depend on the gaps (AI-219).
  const user = userEvent.setup({ delay: null });

  render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api}>
        {opts.ui ?? <RouterProvider router={router} />}
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  return {
    milestones,
    epicBreakdowns,
    spendCapsStore,
    modelCatalogStore,
    taskEvals,
    improveRuns,
    projectLogos,
    releaseNotes,
    digestSummaries,
    reviewFindings,
    configChanges,
    autopilotLog,
    baselineConfigs,
    user,
    router,
    queryClient,
    tracker,
    runs,
    /**
     * `runs` as the API writes them (AI-455): a task ended through it has its ticket's stored
     * cost totals rewritten, whether or not a page has already read the project's costs.
     */
    costedRuns: recordCostsOnRunEnd(runs, new TicketCosts(ticketCosts, runs)),
    quota,
    codeHost,
    connections,
    deployments,
    releaseRequests,
    routing,
    service: new TicketService(tracker),
    /**
     * AI-894: delivers the queue's due queued approvals to their callback with the invoker's
     * token, as Cloud Tasks does; returns each delivery's HTTP status.
     */
    deliverQueued: async (now = new Date()) => {
      const statuses: number[] = [];
      for (const check of opts.watchdogQueue?.takeDue(now) ?? []) {
        // AI-896: a queued plan change approval, too.
        const path =
          check.kind === "breakdown_approve"
            ? `/projects/${check.projectId}/epics/${check.epicId}/approve-finish`
            : check.kind === "plan_approve"
              ? `/projects/${check.projectId}/plan-change/approve-finish`
              : // AI-897: an accepted config change's PR.
                check.kind === "config_accept"
                ? `/projects/${check.projectId}/config-changes/${check.changeId}/accept-finish`
                : null;
        if (!path) continue;
        const res = await app.fetch(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { authorization: "Bearer invoker" },
          }),
        );
        statuses.push(res.status);
      }
      return statuses;
    },
  };
}

/** A ticket that meets the Definition of Ready. */
export const readyStory = {
  type: "feature" as const,
  title: "Board",
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S" as const,
  sizeReason: "one screen",
};
