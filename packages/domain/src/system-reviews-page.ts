import {
  FINDING_CLAIM_STALE_MS,
  LIVE_WEEKLY_REVIEW_TYPES,
  FindingDecisionInput,
  SYSTEM_REVIEW_LIST_MAX,
  SYSTEM_REVIEW_SUMMARY_LIMITS,
  SystemReviewType,
  WorkTrackerError,
  type EventActor,
  type MilestoneReviewStore,
  type Project,
  type ProjectSystemReviews,
  type SeverityCounts,
  type SystemReviewFinding,
  type SystemReviewRun,
  type SystemReviewStart,
  type SystemReviewStore,
  type SystemReviewSummary,
  type SystemReviewSummaryStore,
  type SystemReviewTypeState,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import type { MilestoneReviewService } from "./milestone-review";
import { requireCan } from "./permissions";
import { reviewTrend } from "./system-review-trends";
import type { TicketService } from "./tickets";
import { projectSkipReason, weekOf } from "./weekly-reviews";

/**
 * The Reviews page (AI-584, epic AI-580): each project's latest review of every type
 * (architecture, security, design, product) from the system review record (ADR-0218), how old it
 * is, its open findings, and how a review of that type starts; across projects, one row each.
 * Andy decides findings here: a ticket in Ideas, or dismissed with a reason. A milestone-review
 * finding is decided through its milestone review (ADR-0200), which re-records the run; a security
 * finding (an open risk) is decided on the run itself, and the next merged review of the same repo
 * carries the decision to the same risk id. The web page and MCP `system_reviews` read this.
 */

const DAY_MS = 86_400_000;

/** A type's latest run older than this many days is stale (the reviews recur weekly). */
export const SYSTEM_REVIEW_STALE_DAYS = 14;

/** Open findings of a run by severity: every reported one less the listed ones Andy decided. */
export function openSeverityCounts(
  run: Pick<SystemReviewRun, "severityCounts" | "findings">,
): SeverityCounts {
  const out = { ...run.severityCounts };
  for (const f of run.findings) {
    if (f.status !== "open") out[f.severity] = Math.max(0, out[f.severity] - 1);
  }
  return out;
}
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A ticketed claim with no ticket yet, older than FINDING_CLAIM_STALE_MS: its call died. */
export function staleSystemFindingClaim(f: SystemReviewFinding, nowMs: number): boolean {
  return (
    f.status === "ticketed" &&
    f.ticketKey === null &&
    !!f.decidedAt &&
    nowMs - Date.parse(f.decidedAt) > FINDING_CLAIM_STALE_MS
  );
}

/** The line a finding's ticket carries, so a retried decision finds it instead of a duplicate. */
export const systemFindingMarker = (runId: string, findingId: string) =>
  `(system review ${runId}, finding ${findingId})`;

const TYPE_LABEL: Record<SystemReviewType, string> = {
  architecture: "Architecture",
  security: "Security",
  design: "Design",
  product: "Product",
};

const NOTE: Record<SystemReviewType, string> = {
  architecture:
    "Weekly, every project with the switch on (Settings → Automation), plus milestone-end reviews.",
  security:
    "Weekly on Mondays: the system security review opens a PR, recorded here when it merges.",
  design:
    "Weekly, every project with the switch on (Settings → Automation): screens against the repo's UX rules. Not applicable without a web UI.",
  product:
    "Weekly, every project with a brief and the switch on (Settings → Automation), plus milestone-end reviews.",
};

/** How a review of `type` starts for `project` today (or where it is set); null when nothing can. */
export function reviewStart(project: Project, type: SystemReviewType): SystemReviewStart | null {
  const repo = project.repos.find((r) => REPO.test(r));
  if (type === "security") {
    return repo
      ? {
          label: "Run security review",
          href: `https://github.com/${repo}/actions/workflows/system-security-review.yml`,
          external: true,
        }
      : null;
  }
  if (type === "architecture" || type === "product") {
    // A milestone-end review covers both: started on a done milestone's page (roadmap row).
    return {
      label: "Start a milestone review",
      href: `/p/${encodeURIComponent(project.id)}/roadmap`,
      external: false,
    };
  }
  // Design is weekly only (AI-589): it starts by itself; the switch is where Andy changes it.
  return {
    label: "Weekly review settings",
    href: `/p/${encodeURIComponent(project.id)}/settings#automation`,
    external: false,
  };
}

/**
 * A live weekly type with its switch on, on a project that can start tasks, whose week hasn't
 * been recorded yet (AI-591): Run now would be refused otherwise.
 */
export function canRunNow(
  project: Project,
  type: SystemReviewType,
  latest: SystemReviewRun | null = null,
  nowMs: number = Date.now(),
): boolean {
  if (type === "security" || !LIVE_WEEKLY_REVIEW_TYPES.includes(type)) return false;
  if (latest?.source.kind === "weekly_review" && latest.source.week === weekOf(new Date(nowMs))) {
    return false;
  }
  return !projectSkipReason(project) && project.systemReviews[type];
}

/** Weekly summaries as the page shows them: done only, newest week first, capped. Pure. */
export function shownSummaries(
  stored: readonly SystemReviewSummary[],
  max = SYSTEM_REVIEW_SUMMARY_LIMITS.history + 1,
): SystemReviewSummary[] {
  return stored
    .filter((s) => s.status === "done")
    .sort((a, b) => b.week.localeCompare(a.week))
    .slice(0, max);
}

/** A project's page from its stored runs (newest first) and weekly summaries. Pure. */
export function projectSystemReviews(
  project: Project,
  runs: readonly SystemReviewRun[],
  nowMs: number,
  summaries: readonly SystemReviewSummary[] = [],
): ProjectSystemReviews {
  const types: SystemReviewTypeState[] = SystemReviewType.options.map((type) => {
    const ofType = runs
      .filter((r) => r.type === type)
      .sort((a, b) => b.ranAt.localeCompare(a.ranAt));
    // A decision made on the previous run of the same repo while this one was being recorded
    // (outside its write) still shows: re-carried on every read, not only at record time.
    const carried = ofType.map((r) => carryDecisions(r, previousOfSource(r, ofType)));
    const latest = carried[0] ?? null;
    const ageDays = latest
      ? Math.max(0, Math.floor((nowMs - Date.parse(latest.ranAt)) / DAY_MS))
      : null;
    return {
      type,
      latest,
      openCounts: latest ? openSeverityCounts(latest) : { critical: 0, high: 0, medium: 0, low: 0 },
      ageDays,
      stale: ageDays === null || ageDays > SYSTEM_REVIEW_STALE_DAYS,
      start: reviewStart(project, type),
      runNow: canRunNow(project, type, latest, nowMs),
      note: NOTE[type],
      runCount: ofType.length,
      trend: reviewTrend(carried, nowMs),
    };
  });
  return {
    projectId: project.id,
    projectKey: project.key,
    projectName: project.name,
    types,
    summaries: shownSummaries(summaries),
  };
}

/** The next older run from the same repo's security review; null for other sources. */
function previousOfSource(
  run: SystemReviewRun,
  newestFirst: readonly SystemReviewRun[],
): SystemReviewRun | null {
  const { source } = run;
  if (source.kind !== "security_review_pr") return null;
  return (
    newestFirst.find(
      (r) =>
        r.id !== run.id && r.source.kind === "security_review_pr" && r.source.repo === source.repo,
    ) ?? null
  );
}

/**
 * Carries Andy's decisions from the previous run of the same source repo onto a new security run:
 * the same risk id keeps its ticket or dismissal. Claims still in flight aren't carried. Pure.
 */
export function carryDecisions(
  run: SystemReviewRun,
  previous: SystemReviewRun | null,
): SystemReviewRun {
  if (!previous) return run;
  const decided = new Map(
    previous.findings
      .filter((f) => f.status === "dismissed" || (f.status === "ticketed" && f.ticketKey))
      .map((f) => [f.id, f]),
  );
  if (decided.size === 0) return run;
  return {
    ...run,
    findings: run.findings.map((f) => {
      const d = f.status === "open" ? decided.get(f.id) : undefined;
      return d
        ? {
            ...f,
            status: d.status,
            ticketKey: d.ticketKey,
            reason: d.reason,
            decidedAt: d.decidedAt,
          }
        : f;
    }),
  };
}

const notFound = (message: string) => new WorkTrackerError("not_found", message);

export class SystemReviewsPage {
  constructor(
    private readonly store: SystemReviewStore,
    private readonly tracker: Pick<WorkTracker, "getProject" | "listProjects" | "listTickets">,
    private readonly tickets: Pick<TicketService, "create">,
    private readonly milestoneReviews: Pick<MilestoneReviewStore, "get">,
    private readonly milestoneDecide: Pick<MilestoneReviewService, "decide"> | null,
    private readonly now: () => Date,
    /** Weekly summaries (AI-593); null: none shown. */
    private readonly summaries: Pick<SystemReviewSummaryStore, "list"> | null = null,
  ) {}

  /** One project's page, with its latest summary and earlier ones. */
  async project(projectId: string): Promise<ProjectSystemReviews> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound(`no project ${projectId}`);
    return this.forProject(project, SYSTEM_REVIEW_SUMMARY_LIMITS.history + 1);
  }

  /** Every project `canRead` allows, in the tracker's order. */
  async all(canRead: (projectId: string) => Promise<boolean>): Promise<ProjectSystemReviews[]> {
    const projects = await this.tracker.listProjects();
    const readable = await Promise.all(projects.map((p) => canRead(p.id)));
    return Promise.all(projects.filter((_, i) => readable[i]).map((p) => this.forProject(p, 1)));
  }

  /** `shown`: summaries returned, the latest first. */
  private async forProject(project: Project, shown: number): Promise<ProjectSystemReviews> {
    const [runs, summaries] = await Promise.all([
      this.store.list(project.id, SYSTEM_REVIEW_LIST_MAX),
      // A few failed or in-progress weeks may sit among the newest rows: read past them.
      this.summaries ? this.summaries.list(project.id, shown + 5) : Promise.resolve([]),
    ]);
    return {
      ...projectSystemReviews(project, runs, this.now().getTime()),
      summaries: shownSummaries(summaries, shown),
    };
  }

  /**
   * Andy's decision on one finding of a run: `ticket` makes a ticket in Ideas (the finding in its
   * body), `dismiss` needs a reason. Refused when already decided, or when a newer review of the
   * same milestone replaced the run.
   */
  async decide(
    projectId: string,
    runId: string,
    findingId: string,
    input: unknown,
    actor: EventActor,
  ): Promise<{ run: SystemReviewRun; ticket: Ticket | null }> {
    requireCan(actor, "start_run", projectId);
    const decision = FindingDecisionInput.parse(input);
    const run = await this.store.get(projectId, runId);
    const finding = run?.findings.find((f) => f.id === findingId);
    if (!run || !finding) throw notFound(`review ${runId} has no finding ${findingId}`);

    if (run.source.kind === "milestone_review") {
      const source = run.source;
      const review = await this.milestoneReviews.get(projectId, source.milestoneId);
      if (!this.milestoneDecide || review?.outputRunId !== source.reviewRunId) {
        throw new DomainError(
          "not_acceptable",
          `a newer review of milestone ${source.milestoneName} replaced this one: decide its findings there`,
        );
      }
      const { ticket } = await this.milestoneDecide.decide(
        projectId,
        source.milestoneId,
        findingId,
        decision,
        actor,
      );
      // The milestone review re-records its runs after each decision.
      return { run: (await this.store.get(projectId, runId)) ?? run, ticket };
    }
    return this.decideOnRun(run, finding, decision, actor);
  }

  private async decideOnRun(
    run: SystemReviewRun,
    finding: SystemReviewFinding,
    decision: FindingDecisionInput,
    actor: EventActor,
  ): Promise<{ run: SystemReviewRun; ticket: Ticket | null }> {
    const { projectId, id: runId } = run;
    const findingId = finding.id;
    const at = this.now().toISOString();
    const nowMs = this.now().getTime();
    // Set inside the claim's transaction: a stale claim is being decided again.
    const claim = { retried: false };
    const withFinding = (r: SystemReviewRun, change: Partial<SystemReviewFinding>) => ({
      ...r,
      findings: r.findings.map((f) => (f.id === findingId ? { ...f, ...change } : f)),
    });
    // Claimed before any ticket exists, so two racing calls can't both make one.
    const claimed = await this.store.update(projectId, runId, (r) => {
      const f = r?.findings.find((x) => x.id === findingId);
      if (!r || !f) throw notFound(`review ${runId} has no finding ${findingId}`);
      if (f.status !== "open" && !staleSystemFindingClaim(f, nowMs)) {
        throw new DomainError(
          "not_acceptable",
          `finding ${findingId} was already ${f.status === "dismissed" ? "dismissed" : "ticketed"}`,
        );
      }
      claim.retried = f.status !== "open";
      return withFinding(r, {
        status: decision.decision === "ticket" ? "ticketed" : "dismissed",
        ticketKey: null,
        reason: decision.decision === "dismiss" ? decision.reason : null,
        decidedAt: at,
      });
    });
    if (!claimed) throw notFound(`no review ${runId}`);
    if (decision.decision === "dismiss") return { run: claimed, ticket: null };

    const marker = systemFindingMarker(runId, findingId);
    let ticket: Ticket;
    try {
      // A stale claim's call may have made the ticket before it died: reuse it, never duplicate.
      const made = claim.retried
        ? (await this.tracker.listTickets(projectId)).find(
            (t) => t.stage !== "cancelled" && t.body.includes(marker),
          )
        : undefined;
      const source = run.source.kind === "security_review_pr" ? ` (${run.source.url})` : "";
      ticket =
        made ??
        (await this.tickets.create(
          projectId,
          {
            title: `${TYPE_LABEL[run.type]} review: ${finding.title}`.slice(0, 200),
            body: [
              `From the ${run.type} review of ${run.ranAt.slice(0, 10)}${source} ${marker}, ${finding.severity}: ${finding.id} ${finding.title}`,
              ...(finding.evidence ? ["", `Evidence: ${finding.evidence}`] : []),
            ]
              .join("\n")
              .slice(0, 20_000),
          },
          actor,
        ));
    } catch (err) {
      // No ticket was made: release the claim so the finding can be decided again.
      await this.store
        .update(projectId, runId, (r) => {
          const f = r?.findings.find((x) => x.id === findingId);
          return r && f?.decidedAt === at
            ? withFinding(r, { status: "open", ticketKey: null, reason: null, decidedAt: null })
            : null;
        })
        .catch(() => undefined);
      throw err;
    }
    const stored = await this.store.update(projectId, runId, (r) => {
      const f = r?.findings.find((x) => x.id === findingId);
      // Another call reclaimed it after ours went stale: its decision stands.
      return r && f?.decidedAt === at ? withFinding(r, { ticketKey: ticket.key }) : null;
    });
    return { run: stored ?? claimed, ticket };
  }
}
