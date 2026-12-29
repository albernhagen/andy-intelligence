import {
  Autopilot,
  ConfigProposals,
  SystemReviewAlertsReader,
  SystemReviewService,
  SystemReviewSummaryService,
  SystemReviewsPage,
} from "@andy/domain";
import { noReviewFindings } from "../config-proposals";
import { chatSummaryWriter } from "../system-review-summary";
import type { DocsContext, planServices } from "./plan";
import { PLATFORM_PROJECT_ID } from "./types";

export type PlanContext = DocsContext & ReturnType<typeof planServices>;

/** The system review record, its page, summaries and Needs-you rows (AI-583, AI-584, AI-591, AI-593). */
export function reviewServices({ deps, late, now, service, chat }: PlanContext) {
  // AI-583: the system review record: merged security reviews (milestone-end reviews were
  // recorded here until AI-770 folded them into the weekly reviews).
  const systemReviews: SystemReviewService | null = deps.systemReviews
    ? new SystemReviewService(deps.systemReviews, now)
    : null;
  // AI-584: the Reviews page reads the record; every finding is decided on its run.
  const systemReviewsPage: SystemReviewsPage | null = deps.systemReviews
    ? new SystemReviewsPage(
        deps.systemReviews,
        deps.tracker,
        service,
        now,
        deps.systemReviewSummaries ?? null,
      )
    : null;
  late.systemReviewsPage = systemReviewsPage;
  // AI-593: the weekly summary, written by one capped chat turn per project and week after the
  // weekly review pass; null without the record, the summary store or the chat gateway.
  const systemReviewSummaries: SystemReviewSummaryService | null =
    deps.systemReviews && deps.systemReviewSummaries && chat
      ? new SystemReviewSummaryService({
          tracker: deps.tracker,
          reviews: deps.systemReviews,
          summaries: deps.systemReviewSummaries,
          runs: deps.runs,
          // AI-1361: the week's merges and the project's model spend, both optional.
          notes: deps.releaseNotes ?? null,
          spend: deps.spendLedger ?? null,
          writer: chatSummaryWriter(chat),
          now,
        })
      : null;
  // AI-591: review rows in Needs-you, read from the record and the weekly tasks (cached a minute).
  const systemReviewAlerts: SystemReviewAlertsReader | null = deps.systemReviews
    ? new SystemReviewAlertsReader({
        tracker: deps.tracker,
        store: deps.systemReviews,
        runs: deps.runs,
        now,
      })
    : null;
  return { systemReviews, systemReviewsPage, systemReviewSummaries, systemReviewAlerts };
}

export type ReviewContext = PlanContext & ReturnType<typeof reviewServices>;

/** Settings proposals from repeated problems (AI-515) and Autopilot's decisions on them (AI-717). */
export function configServices({
  deps,
  late,
  now,
  service,
  host,
  appUrl,
  autopilotLog,
}: ReviewContext) {
  const configProposals = deps.configChanges
    ? new ConfigProposals(
        deps.tracker,
        deps.reviewFindings ?? noReviewFindings,
        deps.configChanges,
        now,
        undefined,
        undefined,
        deps.runs,
        undefined,
        // AI-540: accepting opens the App's PR adding the rule to the file.
        host,
        // AI-567 (ADR-0214): managed projects' platform-wide lessons become tickets in project
        // `ai`, the platform's own (its repo is the baseline source), capped per project per day.
        { projectId: PLATFORM_PROJECT_ID, tickets: service, comments: deps.tracker, appUrl },
      )
    : null;
  late.configProposals = configProposals;
  // AI-897 (ADR-0300): Andy's accept opens its PR in the background; no queue: inline.
  configProposals?.queueAcceptsOn(deps.watchdog?.queue ?? null);
  // AI-717 (ADR-0247): Autopilot decides what each sweep leaves pending, by its recommendation.
  // One log for both, so the daily cap and Undo see every action (`autopilotLog`).
  const autopilot =
    configProposals && deps.configChanges
      ? new Autopilot(deps.tracker, autopilotLog, configProposals, deps.configChanges, host, now)
      : null;
  if (configProposals && autopilot) {
    configProposals.onSwept((projectId) => autopilot.decideConfigChanges(projectId));
  }
  return { configProposals, autopilot };
}
