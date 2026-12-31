import {
  notFound,
  stallLinesOf,
  type AutopilotAction,
  type AutopilotLog,
  type Digest,
  type Project,
  type QuotaStore,
  type Run,
  type RunStore,
  type Stall,
  type StallStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  buildDigest,
  LIVE_SLACK_MS,
  MAX_DIGEST_QUOTA_CLEARS,
  MAX_DIGEST_RUNS,
  MAX_DIGEST_TICKET_READS,
  type DigestData,
  type DigestWindow,
} from "./digest";
import { MilestoneHolds, milestoneOrderOf, type MilestoneReader } from "./milestone-holds";
import type { DispatchFacts, DispatchFactsReader } from "./next-up";
import type { MergeHoldReader } from "./merge-holds";
import type { EffectiveRouting } from "./route-resolver";
import { ProjectTickets } from "./ticket-snapshots";

/** The digest's stall fields from the open stalls read; null: not read. */
function stallFields(open: readonly Stall[] | null): Pick<DigestData, "openStalls" | "stalls"> {
  return open
    ? { openStalls: open.length, stalls: stallLinesOf(open) }
    : { openStalls: null, stalls: [] };
}

/**
 * Gathers a digest's data with a bounded number of reads (ADR-0028): tickets, open questions,
 * active runs, ended runs and quota, plus two reads (history, runs) per ticket that changed in
 * the window or waits in review, at most `MAX_DIGEST_TICKET_READS` tickets.
 */
export class DigestReader {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly runs: RunStore,
    private readonly quota: QuotaStore | null,
    private readonly now: () => Date = () => new Date(),
    /** AI-318: the project's tickets through the snapshot, so a call reads only what changed. */
    private readonly tickets: ProjectTickets = new ProjectTickets(tracker),
    /** AI-382: merge holds from the queue records; null: none shown. */
    private readonly holds: MergeHoldReader | null = null,
    /** AI-385: the dispatcher's facts for the next-up dry run; null: no handover. */
    private readonly dispatch: Pick<DispatchFactsReader, "facts"> | null = null,
    /** AI-385: milestones, for why a Ready ticket waits (ADR-0131); null holds those with one. */
    private readonly milestones: MilestoneReader | null = null,
    /** AI-721: the Autopilot log, for its choices in the window; null: none shown. */
    private readonly autopilot: Pick<AutopilotLog, "get"> | null = null,
    /** AI-987: the stall check's records, for the open stall count; null: not shown. */
    private readonly stalls: Pick<StallStore, "listOpen"> | null = null,
    /** AI-1497: the project's quota levels; null: the §5 defaults. */
    private readonly routing: {
      routingOf(projectId: string): Promise<EffectiveRouting>;
    } | null = null,
  ) {}

  async digest(projectId: string, window: DigestWindow): Promise<Digest> {
    const now = this.now();
    const handover = this.handoverWanted(window, now);
    // AI-385: the handover counts agent tasks in every project, so it reads the list instead.
    const projects = handover ? await this.tracker.listProjects() : null;
    const project = projects
      ? projects.find((p) => p.id === projectId)
      : await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const from = window.from.toISOString();
    const to = window.to.toISOString();
    const [
      tickets,
      questions,
      activeRuns,
      ended,
      quota,
      quotaClears,
      mergeHolds,
      autopilot,
      levels,
    ] = await Promise.all([
      this.tickets.list(projectId),
      this.tracker.listQuestions({ projectId, status: "open" }),
      this.runs.listActive(projectId),
      this.runs.listEndedBetween(projectId, from, to, MAX_DIGEST_RUNS),
      this.quota ? this.quota.latest("claude-sub") : Promise.resolve([]),
      this.quota
        ? this.quota.clearsSince("claude-sub", from, MAX_DIGEST_QUOTA_CLEARS)
        : Promise.resolve([]),
      this.holds ? this.holds.forRepos(project.repos) : Promise.resolve([]),
      this.autopilotActions(projectId),
      this.quotaLevels(projectId),
    ]);
    const live = window.to.getTime() >= now.getTime() - LIVE_SLACK_MS;
    const open = live ? await this.openStalls(projectId) : null;

    const openQuestions = new Map<string, number>();
    for (const q of questions)
      openQuestions.set(q.ticketId, (openQuestions.get(q.ticketId) ?? 0) + 1);
    const questionLines = new Map<string, string>();
    for (const q of [...questions].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      if (!questionLines.has(q.ticketId)) questionLines.set(q.ticketId, q.text);
    }

    // In review first (AI-385: their PRs are the handover's open PRs), then the latest changed.
    const inReview = (t: Ticket) => t.stage === "ready_for_review" && !t.archived;
    const toRead = tickets
      .filter((t) => t.updatedAt >= from || inReview(t))
      .sort(
        (a, b) =>
          Number(inReview(b)) - Number(inReview(a)) || b.updatedAt.localeCompare(a.updatedAt),
      );
    const read = toRead.slice(0, MAX_DIGEST_TICKET_READS);
    const histories = await Promise.all(
      read.map(async (t) => {
        const [events, runs] = await Promise.all([
          this.tracker.listEvents(projectId, t.id),
          this.runs.listForTicket(projectId, t.id),
        ]);
        return { id: t.id, events, runs };
      }),
    );

    const handoverData = projects
      ? await this.handoverInput(project, projects, tickets, activeRuns)
      : undefined;

    return buildDigest(window, {
      project,
      tickets,
      openQuestions,
      questionLines,
      activeRuns,
      endedRuns: ended.runs,
      ticketRuns: new Map(histories.map((h) => [h.id, h.runs])),
      ticketEvents: new Map(histories.map((h) => [h.id, h.events])),
      quota,
      ...levels,
      quotaClears,
      mergeHolds,
      autopilot,
      ...stallFields(open),
      ...(handoverData ? { handover: handoverData } : {}),
      truncated: toRead.length > read.length || !ended.complete,
      now,
    });
  }

  /** The digest's quota levels, from the project's routing (AI-1497). */
  private async quotaLevels(projectId: string): Promise<Pick<DigestData, "quotaThresholds">> {
    if (!this.routing) return {};
    const { providers } = await this.routing.routingOf(projectId);
    return { quotaThresholds: providers["claude-sub"] };
  }

  /** The project's Autopilot log (one read); an unreadable log leaves the section out. */
  private async autopilotActions(projectId: string): Promise<readonly AutopilotAction[]> {
    if (!this.autopilot) return [];
    try {
      return (await this.autopilot.get(projectId))?.actions ?? [];
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "digest: autopilot log unreadable",
          component: "digest",
          projectId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return [];
    }
  }

  /** The project's open stalls (one capped read); an unreadable count is left out and logged. */
  private async openStalls(projectId: string): Promise<Stall[] | null> {
    if (!this.stalls) return null;
    try {
      return await this.stalls.listOpen(projectId);
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "digest: open stalls unreadable",
          component: "digest",
          projectId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return null;
    }
  }

  /** The handover is gathered only for a window that reaches now, when dispatch is wired. */
  private handoverWanted(window: DigestWindow, now: Date): boolean {
    return this.dispatch !== null && window.to.getTime() >= now.getTime() - LIVE_SLACK_MS;
  }

  /**
   * The next-up dry run's own reads: the dispatcher's facts (runner, routing, quota, the other
   * projects' active tasks; none per ticket) and one read per milestone a Ready ticket is in.
   */
  private async handoverInput(
    project: Project,
    projects: readonly Project[],
    tickets: readonly Ticket[],
    active: readonly Run[],
  ): Promise<DigestData["handover"] | undefined> {
    const holds = new MilestoneHolds(
      this.milestones,
      project.id,
      milestoneOrderOf(project, this.tracker),
    );
    const ready = tickets.filter((t) => t.stage === "ready" && t.type !== "epic" && !t.archived);
    let facts: DispatchFacts;
    let reasons: (readonly [string, string | null])[];
    try {
      [facts, reasons] = await Promise.all([
        this.dispatch!.facts(project.id, { projects, active }),
        Promise.all(ready.map(async (t) => [t.id, await holds.reasonFor(t, tickets)] as const)),
      ]);
    } catch (err) {
      // The rest of the digest still shows; the handover is left out and the failure logged.
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "digest handover: dispatch facts unreadable",
          component: "digest",
          projectId: project.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return undefined;
    }
    const milestoneHolds = new Map(
      reasons.filter((r): r is readonly [string, string] => r[1] !== null),
    );
    return { project, milestoneHolds, facts };
  }
}
