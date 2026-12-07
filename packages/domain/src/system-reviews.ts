import {
  MILESTONE_REVIEW_SECTIONS,
  SYSTEM_REVIEW_LIMITS,
  SYSTEM_REVIEW_LIST_MAX,
  SecurityReviewRecord,
  reviewFindings,
  severityCounts,
  systemReviewRunId,
  verdictFor,
  worstFirst,
  type CodeHost,
  type CodeHostEvent,
  type MilestoneReview,
  type MilestoneReviewStore,
  type MilestoneStore,
  type ReviewFindingView,
  type SystemReviewFinding,
  type SystemReviewRun,
  type SystemReviewSource,
  type SystemReviewStore,
} from "@andy/contracts";
import { carryDecisions } from "./system-reviews-page";

/**
 * System review record (AI-583, ADR-0218): fills the one store every review type writes to.
 *
 * - Milestone-end reviews (AI-483): one run per section (architecture, security, product) when
 *   the result lands, re-recorded after each of Andy's decisions so each finding carries it.
 *   Decisions stay in the milestone review's own flow (web and MCP); this only mirrors them.
 * - The weekly system security review: when its PR merges into a project repo's default branch,
 *   one security run from the merged `docs/security/review-coverage.md` (one file read): its
 *   coverage table and open risks, from the block CI writes (`scripts/security-review-coverage.mjs`).
 *
 * Recording never throws into its caller: a failure is logged, and the next event re-records.
 */

export const SECURITY_REVIEW_REPORT = "docs/security/review-coverage.md";
/** The review PR's branch and title, as `system-security-review-run.yml` opens it. */
const REVIEW_BRANCH = /^security\/system-review-/;
const REVIEW_TITLE = /^Security: system review \d{4}-\d{2}-\d{2}$/;
const RECORD_START = "<!-- system-review-record";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "system-reviews", ...fields }));
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export interface SecurityReport {
  /** Front matter `result`: `pass` or `shallow`; null when missing. */
  result: string | null;
  /** The block, or null: none (a report written before AI-583) or a malformed one. */
  record: SecurityReviewRecord | null;
  /** The report has a block that doesn't parse: nothing is recorded, so a redelivery retries. */
  malformed: boolean;
}

/** Reads `review-coverage.md`: its front matter result and the record block. Pure. */
export function parseSecurityReport(text: string): SecurityReport {
  const t = text.replace(/\r\n/g, "\n");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(t)?.[1] ?? "";
  const result = /^result:\s*(\S+)\s*$/m.exec(front)?.[1] ?? null;
  const at = t.lastIndexOf(RECORD_START);
  if (at === -1) return { result, record: null, malformed: false };
  const body = t.slice(at + RECORD_START.length);
  const end = body.indexOf("-->");
  let record: SecurityReport["record"] = null;
  if (end !== -1) {
    try {
      const parsed = SecurityReviewRecord.safeParse(JSON.parse(body.slice(0, end).trim()));
      record = parsed.success ? parsed.data : null;
    } catch {
      record = null;
    }
  }
  return { result, record, malformed: record === null };
}

/** A security run from a merged review's report: open risks are its findings. Pure. */
export function securityRun(input: {
  projectId: string;
  source: Extract<SystemReviewSource, { kind: "security_review_pr" }>;
  report: SecurityReport;
  at: string;
}): SystemReviewRun {
  const { report, source, at } = input;
  const risks = report.record?.openRisks ?? [];
  const findings: SystemReviewFinding[] = worstFirst(risks).map((r) => ({
    id: r.id,
    severity: r.severity,
    title: cap(r.title, SYSTEM_REVIEW_LIMITS.title),
    evidence: "",
    status: "open",
    ticketKey: null,
    reason: null,
  }));
  const counts = report.record?.openRisksBySeverity ?? severityCounts(risks);
  const total = report.record?.openRisksTotal ?? 0;
  const shallow = report.result !== null && report.result !== "pass";
  // No list (a report written before AI-583): risks weren't counted, so never a clean pass.
  const verdict = shallow ? "fail" : report.record ? verdictFor(counts) : "concerns";
  const listed = `${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low`;
  const summary = !report.record
    ? `System security review merged (result: ${report.result ?? "unknown"}). Its report has no risk list (written before AI-583), so open risks aren't counted.`
    : [
        `System security review merged: ${total} open risk(s)${total > risks.length ? `, ${risks.length} listed` : ""} (${listed}).`,
        shallow ? `Coverage result: ${report.result}.` : "Coverage met every floor.",
      ].join(" ");
  return {
    id: systemReviewRunId(source, "security"),
    projectId: input.projectId,
    type: "security",
    ranAt: at,
    verdict,
    summary,
    source,
    coverage: report.record?.coverage ?? [],
    severityCounts: counts,
    findings,
    findingsTotal: total,
    sourceVersion: at,
    recordedAt: at,
  };
}

const findingStatus = (
  f: ReviewFindingView,
): Pick<SystemReviewFinding, "status" | "ticketKey" | "reason" | "decidedAt"> =>
  !f.decision
    ? { status: "open", ticketKey: null, reason: null }
    : f.decision.state === "dismissed"
      ? {
          status: "dismissed",
          ticketKey: null,
          reason: f.decision.reason,
          decidedAt: f.decision.decidedAt,
        }
      : // AI-584: the claim time, so a dead claim (no key yet) reads as stale on the Reviews page.
        {
          status: "ticketed",
          ticketKey: f.decision.ticketKey,
          reason: null,
          decidedAt: f.decision.decidedAt,
        };

/**
 * One run per section of a milestone review's landed result, with Andy's decisions on the
 * findings; none before a result lands. `ranAt` keeps each run's first record time.
 */
export function milestoneReviewRuns(input: {
  review: MilestoneReview;
  milestoneName: string;
  firstRecorded: (id: string) => string | null;
  at: string;
}): SystemReviewRun[] {
  const { review, at } = input;
  const { output, outputRunId } = review;
  if (!output || !outputRunId) return [];
  const all = reviewFindings(review);
  return MILESTONE_REVIEW_SECTIONS.map((section) => {
    const source: SystemReviewSource = {
      kind: "milestone_review",
      milestoneId: review.milestoneId,
      milestoneName: input.milestoneName.slice(0, 200),
      reviewRunId: outputRunId,
    };
    const id = systemReviewRunId(source, section);
    const own = worstFirst(all.filter((f) => f.section === section));
    const counts = severityCounts(own);
    return {
      id,
      projectId: review.projectId,
      type: section,
      ranAt: input.firstRecorded(id) ?? at,
      verdict: verdictFor(counts),
      summary: output[section].summary,
      source,
      coverage: [],
      severityCounts: counts,
      findings: own.map((f) => ({
        id: f.id,
        severity: f.severity,
        title: f.title,
        evidence: f.evidence,
        ...findingStatus(f),
      })),
      findingsTotal: own.length,
      sourceVersion: review.updatedAt,
      recordedAt: at,
    };
  });
}

export class SystemReviewService {
  constructor(
    private readonly store: SystemReviewStore,
    private readonly milestoneReviews: Pick<MilestoneReviewStore, "get">,
    private readonly milestones: Pick<MilestoneStore, "get">,
    private readonly now: () => Date,
  ) {}

  /**
   * Re-records a milestone review's runs from its stored state (read fresh, so a late call
   * writes the latest decisions; the store keeps the newest `sourceVersion`). Never throws.
   */
  async recordMilestoneReview(projectId: string, milestoneId: string): Promise<void> {
    try {
      const review = await this.milestoneReviews.get(projectId, milestoneId);
      if (!review?.output) return;
      const milestone = await this.milestones.get(projectId, milestoneId);
      const at = this.now().toISOString();
      const ids = MILESTONE_REVIEW_SECTIONS.map((s) =>
        systemReviewRunId(
          {
            kind: "milestone_review",
            milestoneId,
            milestoneName: "",
            reviewRunId: review.outputRunId ?? "-",
          },
          s,
        ),
      );
      const stored = new Map<string, string>();
      for (const id of ids) {
        const run = await this.store.get(projectId, id);
        if (run) stored.set(id, run.ranAt);
      }
      const runs = milestoneReviewRuns({
        review,
        milestoneName: milestone?.name ?? milestoneId,
        firstRecorded: (id) => stored.get(id) ?? null,
        at,
      });
      // Each section on its own: one failed write never drops the others.
      const results = await Promise.allSettled(runs.map((run) => this.store.put(run)));
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          log("ERROR", "milestone review section not recorded", {
            projectId,
            milestoneId,
            type: runs[i]?.type,
            error: errorText(r.reason),
          });
        }
      });
    } catch (err) {
      log("ERROR", "milestone review not recorded", {
        projectId,
        milestoneId,
        error: errorText(err),
      });
    }
  }

  /**
   * A merged weekly system security review PR (its branch and title, into the default branch):
   * one security run from the merged report, read once at the merge commit. A replay of a
   * recorded merge reads nothing. Other events are ignored. Never throws.
   */
  async recordSecurityReviewMerge(
    event: CodeHostEvent,
    codeHost: Pick<CodeHost, "readFile">,
  ): Promise<"recorded" | "skipped"> {
    if (event.kind !== "pull_request") return "skipped";
    const pr = event.pullRequest;
    if (
      event.action !== "closed" ||
      pr.state !== "merged" ||
      !pr.intoDefaultBranch ||
      pr.fromFork ||
      !pr.mergeSha ||
      !REVIEW_BRANCH.test(pr.headRef) ||
      !REVIEW_TITLE.test(pr.title)
    ) {
      return "skipped";
    }
    const source = {
      kind: "security_review_pr" as const,
      repo: event.repo,
      number: pr.number,
      url: pr.url,
      mergeSha: pr.mergeSha,
    };
    const fields = { projectId: event.projectId, repo: event.repo, pr: pr.number };
    try {
      if (await this.store.get(event.projectId, systemReviewRunId(source, "security"))) {
        return "skipped";
      }
      const text = await codeHost.readFile(event.repo, SECURITY_REVIEW_REPORT, pr.mergeSha);
      if (text === null) {
        log("WARNING", "security review merged without its report", fields);
        return "skipped";
      }
      const report = parseSecurityReport(text);
      if (report.malformed) {
        // Not stored, so a redelivery (or a fixed parser) reads it again; never a false "pass".
        log("WARNING", "security review report has a malformed record block", fields);
        return "skipped";
      }
      // AI-584: the same risk keeps Andy's decision from the repo's previous review.
      const previous =
        (await this.store.list(event.projectId, SYSTEM_REVIEW_LIST_MAX)).find(
          (r) =>
            r.type === "security" &&
            r.source.kind === "security_review_pr" &&
            r.source.repo === event.repo,
        ) ?? null;
      const run = carryDecisions(
        securityRun({ projectId: event.projectId, source, report, at: event.receivedAt }),
        previous,
      );
      await this.store.put({ ...run, recordedAt: this.now().toISOString() });
      log("INFO", "security review recorded", { ...fields, verdict: run.verdict });
      return "recorded";
    } catch (err) {
      log("ERROR", "security review not recorded", { ...fields, error: errorText(err) });
      return "skipped";
    }
  }
}
