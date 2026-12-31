import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import {
  FirestoreCodeEventLog,
  FirestoreConfigChangeStore,
  FirestoreReviewFindingLog,
  FirestoreMergeQueueStore,
  FirestoreFileLeaseStore,
  FirestoreBaselineConfigStore,
  FirestoreReleaseNoteStore,
  FirestoreDigestSummaryStore,
  FirestoreStallStore,
  GcpCodeHostConnectionStore,
  SecretManagerVersions,
  SecretManagerAgentTokenSource,
  FirestoreAgentTokenSyncLedger,
  FirestoreOAuthGrantStore,
  FirestoreQuotaStore,
  FirestoreDeploymentStore,
  FirestoreReleaseRequestStore,
  FirestoreMilestoneStore,
  FirestoreEpicBreakdownStore,
  FirestoreSystemReviewStore,
  FirestoreReviewDispatchLedger,
  FirestoreTaskEvalStore,
  FirestoreChangeRecordStore,
  FirestoreImproveRunStore,
  FirestoreSystemReviewSummaryStore,
  FirestoreRoutingConfigStore,
  FirestoreProjectLogoStore,
  FirestoreSpendCapsStore,
  FirestoreModelCatalogStore,
  FirestoreTicketCostStore,
  FirestoreDashboardDayStore,
  FirestoreCodeHostCallDayStore,
  FirestoreStageMoveStore,
  FirestoreTicketSnapshotStore,
  FirestorePrOutcomeStore,
  FirestoreProjectVersions,
  FirestoreLiveSignals,
  FirestorePushSubscriptionStore,
  FirestoreRunStore,
  FirestoreSpendLedger,
  FirestoreSpendNoticeLedger,
  FirestoreDependencyBumpLedger,
  FirestoreAlertTicketLedger,
  FirestoreCatchUpLedger,
  FirestoreItemChatStore,
  FirestoreAutopilotLog,
  FirestoreIdeaReviewStore,
  FirestoreWorkTracker,
  CloudTasksWatchdogQueue,
  CloudTasksNotifyFlushQueue,
  FirestoreNotifyLedger,
  countFirestoreReads,
  createFirestore,
} from "@andy/store";
import { withLiveSignals } from "@andy/domain";
import { HttpHealthProbe } from "./health-probe";
import { createApp } from "./app";
import { CLAUDE_API_KEY_SECRET, ClaudeChatModel } from "./claude-chat";
import { anthropicModelLister } from "./model-refresh";
import { parseAllowList } from "./auth";
import { firebaseVerifier } from "./firebase";
import { ClientMetadataResolver } from "./mcp";
import { ResendNotifier, emailConfigFromEnv } from "./notifier-email";
import { ownerOnlyAccess } from "./project-access";
import { staticCacheHeaders } from "./static-cache";
import { pushConfigFromEnv, pushSenderFor } from "./push-sender";
import { addReads, logBackgroundReads } from "./read-meter";
import { logGitHubCalls, storeCallDaysIn } from "./github/call-meter";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing required env var ${name}`);
  return value;
}

async function main() {
  const projectId = requireEnv("GCP_PROJECT_ID");
  const allowedEmails = parseAllowList(requireEnv("ALLOWED_EMAILS"));
  const port = Number(process.env.PORT ?? 8080);
  const db = createFirestore(projectId);
  // AI-710: every Firestore read counts toward the read log, whichever store makes it; reads no
  // request or dispatch waited on are logged once a minute as background reads.
  countFirestoreReads(db, addReads);
  logBackgroundReads();
  // AI-917: GitHub calls per caller, once a minute.
  logGitHubCalls();
  // AI-1060: and per project and day, stored for Insights at each flush.
  const codeHostCallDays = new FirestoreCodeHostCallDayStore(db);
  const tracker = new FirestoreWorkTracker(db);
  // AI-1132: only existing projects keep their own count; others add to the platform row.
  storeCallDaysIn(codeHostCallDays, async () => (await tracker.listProjects()).map((p) => p.id));
  // MCP is on only when the public URL is set (it is the OAuth issuer and resource).
  const publicUrl = process.env.PUBLIC_URL?.replace(/\/+$/, "");
  // Run watchdog (M1.6b): on when its queue and invoker are set; tasks target the public URL.
  const watchdogQueue = process.env.WATCHDOG_QUEUE;
  const invokerEmail = process.env.WATCHDOG_INVOKER_EMAIL;
  const watchdog =
    publicUrl && watchdogQueue && invokerEmail
      ? {
          queue: new CloudTasksWatchdogQueue({ queue: watchdogQueue, publicUrl, invokerEmail }),
          publicUrl,
          invokerEmail,
        }
      : undefined;
  if (!watchdog) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "run watchdog off: set PUBLIC_URL, WATCHDOG_QUEUE and WATCHDOG_INVOKER_EMAIL",
      }),
    );
  }

  // Needs-you email (AI-77): off, logged once here, until the key and both addresses are set.
  // The window's flush rides the watchdog queue; without it, an in-process timer (local dev).
  // A malformed key leaves email off (AI-479) rather than failing startup.
  const { config: emailConfig, problem: emailProblem } = emailConfigFromEnv(process.env);
  const email =
    emailConfig && publicUrl
      ? {
          notifier: new ResendNotifier(emailConfig),
          ledger: new FirestoreNotifyLedger(db),
          flushQueue:
            watchdogQueue && invokerEmail
              ? new CloudTasksNotifyFlushQueue({ queue: watchdogQueue, publicUrl, invokerEmail })
              : null,
          appUrl: publicUrl,
        }
      : undefined;

  // Phone notifications (AI-792): off, logged once, until both VAPID keys are set (runbook
  // push-notifications.md).
  const pushConfig = pushConfigFromEnv(process.env);
  const push =
    pushConfig && publicUrl
      ? {
          sender: pushSenderFor(pushConfig),
          store: new FirestorePushSubscriptionStore(db),
          publicKey: pushConfig.publicKey,
          appUrl: publicUrl,
        }
      : undefined;

  // One Secret Manager client for chat turns (AI-423), shared across reads of the key.
  const chatSecrets = new SecretManagerVersions(projectId);
  const liveSignals = new FirestoreLiveSignals(db);
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    email,
    emailKeyInvalid: emailProblem === "key_invalid",
    push,
    verifier: firebaseVerifier(projectId),
    allowedEmails,
    version: process.env.K_REVISION ?? "dev",
    // AI-729: the build commit the deploy bakes into the image; RunService ignores anything but a SHA.
    platformSha: process.env.PLATFORM_SHA ?? null,
    webConfig: {
      firebaseApiKey: requireEnv("FIREBASE_API_KEY"),
      firebaseAuthDomain: requireEnv("FIREBASE_AUTH_DOMAIN"),
      projectId,
    },
    readsCountedAtSource: true,
    tracker,
    runs: new FirestoreRunStore(db),
    quota: new FirestoreQuotaStore(db),
    // AI-841 (ADR-0363): each project bump also publishes the signal a browser may listen to.
    projectVersions: withLiveSignals(new FirestoreProjectVersions(db), liveSignals),
    liveSignals,
    deployments: new FirestoreDeploymentStore(db),
    // ADR-0270: one health check of each deploy to a project's first environment.
    healthProbe: new HttpHealthProbe(),
    releaseRequests: new FirestoreReleaseRequestStore(db),
    milestones: new FirestoreMilestoneStore(db),
    epicBreakdowns: new FirestoreEpicBreakdownStore(db),
    systemReviews: new FirestoreSystemReviewStore(db),
    taskEvals: new FirestoreTaskEvalStore(db),
    reviewDispatches: new FirestoreReviewDispatchLedger(db),
    changeRecords: new FirestoreChangeRecordStore(db),
    improveRuns: new FirestoreImproveRunStore(db),
    systemReviewSummaries: new FirestoreSystemReviewSummaryStore(db),
    routing: new FirestoreRoutingConfigStore(db),
    spendCapsStore: new FirestoreSpendCapsStore(db),
    modelCatalogStore: new FirestoreModelCatalogStore(db),
    ticketCosts: new FirestoreTicketCostStore(db),
    dashboardDays: new FirestoreDashboardDayStore(db),
    codeHostCallDays,
    stageMoves: new FirestoreStageMoveStore(db),
    ticketSnapshots: new FirestoreTicketSnapshotStore(db),
    prOutcomes: new FirestorePrOutcomeStore(db),
    projectLogos: new FirestoreProjectLogoStore(db),
    spendLedger: new FirestoreSpendLedger(db),
    // AI-423: the key is read on each turn, so adding it turns chat on without a deploy.
    // AI-477: the weekly model refresh lists Anthropic's models with the same key.
    modelProviders: [
      anthropicModelLister({ readKey: () => chatSecrets.latest(CLAUDE_API_KEY_SECRET) }),
    ],
    chatModel: new ClaudeChatModel({
      readKey: () => chatSecrets.latest(CLAUDE_API_KEY_SECRET),
    }),
    spendNotices: new FirestoreSpendNoticeLedger(db),
    dependencyBumps: new FirestoreDependencyBumpLedger(db),
    catchUps: new FirestoreCatchUpLedger(db),
    itemChats: new FirestoreItemChatStore(db),
    autopilotLog: new FirestoreAutopilotLog(db),
    ideaReviews: new FirestoreIdeaReviewStore(db),
    baselineConfigs: new FirestoreBaselineConfigStore(db),
    configChanges: new FirestoreConfigChangeStore(db),
    reviewFindings: new FirestoreReviewFindingLog(db),
    mergeQueues: new FirestoreMergeQueueStore(db),
    fileLeases: new FirestoreFileLeaseStore(db),
    releaseNotes: new FirestoreReleaseNoteStore(db),
    digestSummaries: new FirestoreDigestSummaryStore(db),
    stalls: new FirestoreStallStore(db),
    // Serve only the public URL's host; the run.app URLs answer /health alone (ADR-0044).
    publicHost: publicUrl ? new URL(publicUrl).host : undefined,
    watchdog,
    // Weekly model refresh (AI-477, ADR-0273): on when the scheduler's service account is set.
    modelRefresh:
      publicUrl && process.env.MODEL_REFRESH_INVOKER_EMAIL
        ? { publicUrl, invokerEmail: process.env.MODEL_REFRESH_INVOKER_EMAIL }
        : undefined,
    // Hosting cost (AI-1351): on when the budget push subscription's service account is set.
    budgetNotification:
      publicUrl && process.env.BUDGET_PUSH_INVOKER_EMAIL
        ? { publicUrl, invokerEmail: process.env.BUDGET_PUSH_INVOKER_EMAIL }
        : undefined,
    // Agent token sync (AI-565, ADR-0212): on when its scheduler's service account is set.
    agentTokenSync:
      publicUrl && process.env.AGENT_TOKEN_SYNC_INVOKER_EMAIL
        ? {
            source: new SecretManagerAgentTokenSource(projectId),
            ledger: new FirestoreAgentTokenSyncLedger(db),
            publicUrl,
            invokerEmail: process.env.AGENT_TOKEN_SYNC_INVOKER_EMAIL,
          }
        : undefined,
    // Production alerts to tickets (AI-1347, ADR-0657): each project opts in with its alert identity.
    alertTickets: publicUrl ? { ledger: new FirestoreAlertTicketLedger(db), publicUrl } : undefined,
    mcp: publicUrl
      ? {
          publicUrl,
          grants: new FirestoreOAuthGrantStore(db),
          clients: new ClientMetadataResolver(),
        }
      : undefined,
    // GitHub App (ADR-0043): connected from the UI; needs the public URL for its manifest.
    github: publicUrl
      ? {
          publicUrl,
          connections: new GcpCodeHostConnectionStore(db, new SecretManagerVersions(projectId)),
          events: new FirestoreCodeEventLog(db),
        }
      : undefined,
  });

  // SPA: serve built web assets; unknown non-API paths fall back to index.html.
  const webRoot = process.env.WEB_ROOT ?? "./public";
  // AI-1236: the page is re-checked on every load (an installed phone app kept an old one).
  app.use("/*", staticCacheHeaders());
  app.use("/*", serveStatic({ root: webRoot }));
  app.get("*", serveStatic({ root: webRoot, path: "index.html" }));

  serve({ fetch: app.fetch, port }, (info) =>
    console.log(JSON.stringify({ severity: "INFO", message: `listening on ${info.port}` })),
  );
}

main().catch((err: unknown) => {
  console.error(JSON.stringify({ severity: "ERROR", message: String(err) }));
  process.exit(1);
});
