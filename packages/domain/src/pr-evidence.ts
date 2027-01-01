import type {
  CodeHost,
  EvidenceCheck,
  EvidenceCoverage,
  EvidencePart,
  EvidenceReview,
  EvidenceState,
  HeadCheck,
  Listing,
  MergeEvidence,
  RequiredCheck,
  ReviewFinding,
  ReviewFindingSource,
  ReviewerRole,
  ScanRefusal,
  Ticket,
} from "@andy/contracts";
import { judgedScans } from "./code-scanning";
import { afterDeferral, REVIEW_CHECKS, type HeadDeferral } from "./gate";
import { openFindingsOn } from "./merge-verdict";

/**
 * The merge card's evidence (AI-548): what a staff engineer checks before merging, read from the
 * code host for the PR's head. Display only: the merge verdict never reads it (it judges from
 * its own facts, `merge-facts.ts`). Each part that can't be read is null and named in `missing`,
 * so the card says which; CI that reports no coverage is not a missing part.
 */

/** Findings read per evidence (ADR-0028), as the merge verdict reads them (`merge-facts.ts`). */
const FINDING_PULLS = 30;
const FINDING_LIMIT = 300;
/** Check runs whose notes are read for coverage, at most (ADR-0028): `*test*` jobs, then `check`. */
const COVERAGE_READS = 2;
/** The note CI's coverage report leaves (`scripts/coverage-report.mjs`). */
export const COVERAGE_ANNOTATION = "Changed-line coverage";

/** Which reviewer reports each review check. */
const REVIEWER: Partial<Record<string, ReviewerRole>> = {
  "adversarial-review": "adversarial",
  "security-review": "security",
};

type EvidenceHost = Pick<
  CodeHost,
  "getPullRequest" | "listRequiredChecks" | "listHeadChecks" | "checkAnnotations"
>;

const warn = (message: string, pr: string, err: unknown) =>
  console.error(
    JSON.stringify({
      severity: "WARNING",
      message,
      pr,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
    }),
  );

/** A read that logs and answers null on failure: one missing part never hides the others. */
async function attempt<T>(what: string, pr: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    warn(`merge evidence: ${what} read failed`, pr, err);
    return null;
  }
}

/** One check's state from every run of that name: any failure fails, any unfinished runs. */
export function stateOf(found: readonly HeadCheck[], review: boolean): EvidenceState {
  if (found.length === 0) return "missing";
  if (found.some((c) => c.status !== "completed")) return "running";
  // A review agent that errored reports `neutral` for Andy to decide (ADR-0025): not a pass.
  const ok = review ? ["success"] : ["success", "neutral", "skipped"];
  return found.every((c) => ok.includes(c.conclusion ?? "")) ? "passed" : "failed";
}

/**
 * AI-1436: a review check's runs that the card reads: skipped ones are left out beside one that
 * ran, the rule the gate applies (`withoutSkipped` in `gate.ts`).
 */
function reviewRuns(found: HeadCheck[]): HeadCheck[] {
  const ran = found.filter((c) => c.conclusion !== "skipped");
  return ran.length > 0 ? ran : found;
}

/**
 * AI-1439: whether the build run's move of review findings to follow-up tickets applies to this
 * head, on the terms `afterDeferral` (`gate.ts`) uses to drop the runs before it.
 */
function moveApplies(deferral: HeadDeferral | null, headSha: string): boolean {
  if (!deferral || deferral.headSha !== headSha || deferral.tickets.length === 0) return false;
  return !Number.isNaN(Date.parse(deferral.at));
}

/**
 * Required checks (reviews left out) and the two reviews, each with its state and link. A check
 * from another reporter than the branch rules name doesn't count, as in the gate (`gate.ts`).
 * AI-1439: a move of this head's findings drops the adversarial review runs that finished before
 * it, as the gate does (ADR-0481: the security review's findings are never moved). AI-1484: a
 * merge GitHub refused over a tool's alerts shows that tool failed (`judgedScans`).
 */
export function checkEvidence(
  required: readonly RequiredCheck[],
  head: Listing<HeadCheck>,
  checksUrl: string,
  move?: { deferral: HeadDeferral | null; headSha: string; refusal?: ScanRefusal | null },
): { checks: EvidenceCheck[]; reviews: Omit<EvidenceReview, "openFindings">[] } {
  const reporter = required.find((r) => r.sourceId !== null)?.sourceId ?? null;
  // AI-1124: a code scanning tool is listed once its check run is on the head, as the gate does.
  const judged = judgedScans(required, head.items, move);
  const pick = (name: string, sourceId: string | null, review: boolean) => {
    const reported = judged.checks.filter(
      (c) =>
        c.name === name &&
        (review
          ? c.sourceId !== null && c.sourceId === sourceId
          : sourceId === null || c.sourceId === sourceId),
    );
    let found = review ? reviewRuns(reported) : reported;
    if (name === "adversarial-review") {
      found = afterDeferral(found, move?.deferral, move?.headSha);
    }
    return {
      name,
      state: stateOf(found, review),
      url: found.find((c) => c.url)?.url ?? checksUrl,
    };
  };
  return {
    checks: judged.required
      .filter((r) => !REVIEW_CHECKS.includes(r.name))
      .slice(0, 100)
      .map((r) => pick(r.name, r.sourceId, false)),
    reviews: REVIEW_CHECKS.map((name) =>
      pick(name, required.find((r) => r.name === name)?.sourceId ?? reporter, true),
    ),
  };
}

/**
 * Open findings per reviewer on exactly this head; null when the read may have been cut short
 * (the project's newest PRs only: a PR missing from a full page may have findings it left out).
 */
export function openFindingsByReviewer(
  recent: readonly Pick<
    ReviewFinding,
    "repo" | "pullNumber" | "headSha" | "severity" | "reviewer" | "platform"
  >[],
  pr: { repo: string; number: number; headSha: string },
  /** AI-1439: this head's should-fix findings moved to follow-up tickets (`openFindingsOn`). */
  deferred = false,
): Record<ReviewerRole, number> | null {
  const pulls = new Set(recent.map((f) => `${f.repo}#${f.pullNumber}`));
  const listed = pulls.has(`${pr.repo}#${pr.number}`);
  if (recent.length >= FINDING_LIMIT || (!listed && pulls.size >= FINDING_PULLS)) return null;
  const open = (role: ReviewerRole) =>
    openFindingsOn(
      recent.filter((f) => f.reviewer === role),
      pr,
      deferred,
    );
  return { adversarial: open("adversarial"), security: open("security") };
}

/** The coverage note's percent: "87.5% (35 of 40 changed code lines run in tests)". */
export function parseCoverage(message: string): number | null {
  const m = /^(\d{1,3}(?:\.\d+)?)%/.exec(message.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 0 && n <= 100 ? n : null;
}

/**
 * The coverage line rebuilt from parsed numbers only, so no CI-written words reach the card or
 * an agent reading MCP: "87.5% (7 of 8 changed code lines)".
 */
export function coverageText(percent: number, message: string): string {
  const m = /\((\d{1,9}) of (\d{1,9}) /.exec(message);
  const counts = m ? ` (${Number(m[1])} of ${Number(m[2])} changed code lines)` : "";
  return `${percent.toFixed(1)}%${counts}`;
}

/**
 * CI's changed-line coverage note, from at most `COVERAGE_READS` finished test checks reported
 * by the reporter the branch rules trust (another app's check named like a test doesn't count).
 * Still CI output the PR's own code runs in, so the card labels it CI-reported (display only).
 */
async function coverageOf(
  host: EvidenceHost,
  repo: string,
  head: Listing<HeadCheck>,
  reporter: string | null,
  pr: string,
): Promise<EvidenceCoverage | null> {
  if (reporter === null) return null;
  // The coverage job: a test check (`check-test`), else `check` (one-job CI, AI-554).
  const rank = (name: string) => (/test/i.test(name) ? 0 : name === "check" ? 1 : 2);
  const candidates = head.items
    .flatMap((c) =>
      c.status === "completed" &&
      c.id &&
      c.sourceId === reporter &&
      rank(c.name) < 2 &&
      !REVIEW_CHECKS.includes(c.name)
        ? [{ id: c.id, url: c.url, rank: rank(c.name) }]
        : [],
    )
    .sort((a, b) => a.rank - b.rank)
    .slice(0, COVERAGE_READS);
  for (const c of candidates) {
    const notes = await attempt("check annotations", pr, () => host.checkAnnotations(repo, c.id));
    const note = notes?.find((a) => a.title === COVERAGE_ANNOTATION);
    const percent = note ? parseCoverage(note.message) : null;
    if (note && percent !== null) {
      return { percent, text: coverageText(percent, note.message), url: c.url ?? `${pr}/checks` };
    }
  }
  return null;
}

/** Drops checks absent from a cut-short listing and names their parts in `missing`. */
export function withoutUnlisted<
  C extends { state: EvidenceState },
  R extends { state: EvidenceState },
>(all: { checks: C[]; reviews: R[] }, missing: EvidencePart[]): { checks: C[]; reviews: R[] } {
  const listed = <T extends { state: EvidenceState }>(xs: T[], part: EvidencePart) => {
    const kept = xs.filter((x) => x.state !== "missing");
    if (kept.length < xs.length) missing.push(part);
    return kept;
  };
  return { checks: listed(all.checks, "checks"), reviews: listed(all.reviews, "reviews") };
}

export class MergeEvidenceReader {
  constructor(
    private readonly host: EvidenceHost,
    /** Recorded review findings (ADR-0097); null: counts unknown. */
    private readonly findings: ReviewFindingSource | null,
  ) {}

  async read(
    ticket: Pick<Ticket, "projectId" | "risk" | "riskReason">,
    pr: { repo: string; number: number; url: string },
    /** AI-1439: the build run's move of review findings to follow-up tickets (ADR-0481). */
    deferral: HeadDeferral | null = null,
    /** AI-1484: the build run's last merge refused over code scanning alerts. */
    refusal: ScanRefusal | null = null,
  ): Promise<MergeEvidence> {
    const risk = ticket.risk ? { level: ticket.risk, reason: ticket.riskReason ?? null } : null;
    const missing: EvidencePart[] = [];
    const found = await attempt("pull request", pr.url, () =>
      this.host.getPullRequest(pr.repo, pr.number),
    );
    if (!found) {
      return {
        headSha: null,
        checks: null,
        reviews: null,
        diff: null,
        risk,
        coverage: null,
        missing: ["pull_request"],
      };
    }
    const checksUrl = `${pr.url}/checks`;
    const source = this.findings;
    const [required, head, recent] = await Promise.all([
      attempt("required checks", pr.url, () =>
        this.host.listRequiredChecks(pr.repo, found.baseRef),
      ),
      attempt("head checks", pr.url, () => this.host.listHeadChecks(pr.repo, found.headSha)),
      source
        ? attempt("review findings", pr.url, () =>
            // AI-957: this PR's verdicts only, not the project's last 100.
            source.forPull(ticket.projectId, pr.repo, pr.number),
          )
        : Promise.resolve(null),
    ]);
    const diff = found.size ? { ...found.size, url: `${pr.url}/files` } : null;
    if (!diff) missing.push("diff");
    const move = { deferral, headSha: found.headSha, refusal };
    const all = required && head ? checkEvidence(required, head, checksUrl, move) : null;
    if (!all) missing.push("checks", "reviews");
    // A cut-short listing: a check absent from it may be on a later page, so it is unknown,
    // not "not reported" (as the gate reads it). Left out, with its part named missing.
    const states = all && head && !head.complete ? withoutUnlisted(all, missing) : all;
    const deferred = moveApplies(deferral, found.headSha);
    const counts = recent
      ? openFindingsByReviewer(recent, { ...pr, headSha: found.headSha }, deferred)
      : null;
    if (source && !counts) missing.push("findings");
    const reviews =
      states?.reviews.map((r) => ({
        ...r,
        openFindings: counts ? counts[REVIEWER[r.name] ?? "adversarial"] : null,
      })) ?? null;
    return {
      headSha: found.headSha.slice(0, 64),
      ...(found.conflicts == null ? {} : { conflicts: found.conflicts }),
      checks: states?.checks ?? null,
      reviews,
      diff,
      risk,
      coverage:
        head && required
          ? await coverageOf(
              this.host,
              pr.repo,
              head,
              required.find((r) => r.sourceId !== null)?.sourceId ?? null,
              pr.url,
            )
          : null,
      missing,
    };
  }
}
