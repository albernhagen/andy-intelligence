import {
  ACTIVE_RUN_STATUSES,
  LIVE_WEEKLY_REVIEW_TYPES,
  SYSTEM_REVIEW_LIST_MAX,
  WEEKLY_REVIEW_STEPS,
  type Project,
  type ProjectSystemReviews,
  type Run,
  type RunStore,
  type SystemReviewAlert,
  type SystemReviewFinding,
  type SystemReviewRun,
  type SystemReviewStore,
  type SystemReviewType,
  type SystemReviewTypeState,
  type WeeklyReviewType,
  type WorkTracker,
} from "@andy/contracts";
import { projectSystemReviews, SYSTEM_REVIEW_STALE_DAYS } from "./system-reviews-page";
import { projectSkipReason } from "./weekly-reviews";

/**
 * Review alerts in Needs-you (AI-591, epic AI-580): a review type that stopped running, failed, or
 * left serious findings open becomes one inbox row with why, what to do and a deep link to its row
 * on the project's Reviews page. Read from the system review record (ADR-0218) and the weekly
 * review tasks; nothing is stored. The web inbox (`GET /api/needs-you`), MCP `list_needs_me`, the
 * Needs-you count and the daily digest read the same rows.
 *
 * - **Stale:** the last good run is older than twice the weekly interval (14 days). A type that
 *   never ran isn't flagged: the Reviews page says how one starts.
 * - **Failed:** the newest weekly task of the type failed after the last stored run, or the newest
 *   security run read less than a coverage floor.
 * - **Findings:** high or critical findings open over 7 days, counted from the first of the
 *   consecutive runs that reported them (the same risk id, or the same title for other sources).
 *
 * Off types (the project's weekly switch) and disabled, paused or repo-less projects get none; a
 * type with a task in flight gets no stale or failed row. A not-applicable run counts as a good
 * run for staleness (its week was looked at; it says what would make it apply) but never as the
 * run whose findings show; so does a skipped week (AI-1508: nothing merged since the last review).
 */

const DAY_MS = 86_400_000;
/** High and critical findings open longer than this many days surface. */
export const REVIEW_FINDING_ALERT_DAYS = 7;
/** Weekly tasks are read this far back for a failure (the stale window). */
const TASK_LOOKBACK_DAYS = SYSTEM_REVIEW_STALE_DAYS;
/** Ended runs read per project for that; newest first, so a cap only drops older ones. */
const TASK_READ_MAX = 200;
/** One read serves the inbox's polls, the counts and the digest for this long. */
export const REVIEW_ALERTS_CACHE_MS = 60_000;
/** Finding titles a findings row names. */
const TITLES_SHOWN = 3;

const LABEL: Record<SystemReviewType, string> = {
  architecture: "Architecture",
  security: "Security",
  design: "Design",
  product: "Product",
  audit: "Merged PR audit",
};

const WEEKLY = new Set<string>(LIVE_WEEKLY_REVIEW_TYPES);
const isWeekly = (t: SystemReviewType): t is WeeklyReviewType => WEEKLY.has(t);

/** Whether a run read the project: not a not-applicable or skipped week. */
const reviewed = (r: SystemReviewRun) => r.verdict !== "not_applicable" && r.verdict !== "skipped";

/** Whether `type` recurs on `project` today: a live weekly type with its switch on, or security. */
export function reviewTypeRecurs(project: Project, type: SystemReviewType): boolean {
  if (projectSkipReason(project)) return false;
  return type === "security" || (isWeekly(type) && project.systemReviews[type]);
}

/** A coverage scope the run read less of than its floor, or null. */
function belowFloor(run: SystemReviewRun) {
  return run.coverage.find((c) => c.required > 0 && c.read / c.required < c.floor) ?? null;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const day = (iso: string) => iso.slice(0, 10);
const daysSince = (iso: string, nowMs: number) =>
  Math.max(0, Math.floor((nowMs - Date.parse(iso)) / DAY_MS));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
const serious = (f: SystemReviewFinding) =>
  f.status === "open" && (f.severity === "high" || f.severity === "critical");

/** The same finding in an older run: the risk id for security PRs, else the title. */
function sameFinding(run: SystemReviewRun, f: SystemReviewFinding) {
  return run.findings.find((g) =>
    run.source.kind === "security_review_pr" ? g.id === f.id : norm(g.title) === norm(f.title),
  );
}

/** When `f` was first reported in the unbroken chain of same-source runs ending at `latest`. */
function firstSeen(
  f: SystemReviewFinding,
  latest: SystemReviewRun,
  newestFirst: SystemReviewRun[],
) {
  let since = latest.ranAt;
  const chain = newestFirst.filter(
    (r) =>
      r.source.kind === latest.source.kind &&
      reviewed(r) &&
      r.ranAt <= latest.ranAt &&
      r.id !== latest.id,
  );
  for (const r of chain) {
    const g = sameFinding(r, f);
    if (!g || g.status !== "open") break;
    since = r.ranAt;
  }
  return since;
}

/**
 * One project's review alerts from its Reviews page state, its stored runs (newest first) and its
 * recently ended runs (any step, newest first). Pure.
 */
export function systemReviewAlerts(
  project: Project,
  page: ProjectSystemReviews,
  runs: readonly SystemReviewRun[],
  endedTasks: readonly Pick<Run, "id" | "step" | "status" | "endedAt" | "error">[],
  nowMs: number,
  activeSteps: ReadonlySet<string> = new Set(),
): SystemReviewAlert[] {
  const out: SystemReviewAlert[] = [];
  for (const state of page.types) {
    const { type } = state;
    if (!reviewTypeRecurs(project, type)) continue;
    const ofType = runs
      .filter((r) => r.type === type)
      .sort((a, b) => b.ranAt.localeCompare(a.ranAt));
    const base = {
      projectId: project.id,
      projectKey: project.key,
      type,
      href: `/p/${encodeURIComponent(project.id)}/reviews#review-${type}`,
      runNow: state.runNow,
      start: state.start,
    };
    // A task of the type already in flight (a retry, a Run now) settles stale and failed alike.
    const running = isWeekly(type) && activeSteps.has(WEEKLY_REVIEW_STEPS[type]);
    const health = running ? null : healthAlert(project.id, state, ofType, endedTasks, nowMs);
    if (health) out.push({ ...base, ...health });
    const findings = findingsAlert(project.id, state, ofType, nowMs);
    if (findings) out.push({ ...base, ...findings });
  }
  return out;
}

type AlertBody = Omit<
  SystemReviewAlert,
  "projectId" | "projectKey" | "type" | "href" | "runNow" | "start"
>;

function healthAlert(
  projectId: string,
  state: SystemReviewTypeState,
  ofType: SystemReviewRun[],
  endedTasks: readonly Pick<Run, "id" | "step" | "status" | "endedAt" | "error">[],
  nowMs: number,
): AlertBody | null {
  const { type } = state;
  const label = LABEL[type];
  const id = (kind: string) => `review:${projectId}:${type}:${kind}`;
  const latest = ofType[0] ?? null;
  const lastGood = ofType.find((r) => !belowFloor(r)) ?? null;
  const lastRan = ofType.find((r) => r.verdict !== "skipped" && !belowFloor(r)) ?? null;
  const goodLine = lastRan
    ? `The last good ${type} review ran on ${day(lastRan.ranAt)}.`
    : `No ${type} review has passed yet.`;

  if (isWeekly(type)) {
    const step = WEEKLY_REVIEW_STEPS[type];
    const newest = endedTasks.find((t) => t.step === step && t.endedAt);
    const endedAt = newest?.endedAt ?? null;
    if (newest?.status === "failed" && endedAt && (!latest || endedAt > latest.ranAt)) {
      const why = newest.error?.trim() ? newest.error.trim() : "it gave no reason";
      return {
        id: id("failed"),
        kind: "failed",
        headline: `${label} review failed`,
        reason: `Its weekly task failed on ${day(endedAt)}: ${why.slice(0, 800)} ${goodLine}`,
        nextStep: "Read the task's log, fix what it names, then press Run now.",
        failedRunId: newest.id,
        since: endedAt,
      };
    }
  }
  const floor = latest ? belowFloor(latest) : null;
  if (latest && floor) {
    return {
      id: id("failed"),
      kind: "failed",
      headline: `${label} review fell below its coverage floor`,
      reason: `The review of ${day(latest.ranAt)} read ${floor.read} of ${floor.required} ${floor.label || floor.scope} (${pct(floor.required ? floor.read / floor.required : 0)}), under the ${pct(floor.floor)} floor. ${goodLine}`,
      nextStep: "Run the review again; if it stays shallow, raise its turn cap.",
      failedRunId: null,
      since: latest.ranAt,
    };
  }
  if (lastGood) {
    const age = daysSince(lastGood.ranAt, nowMs);
    if (age > SYSTEM_REVIEW_STALE_DAYS) {
      return {
        id: id("stale"),
        kind: "stale",
        headline: `${label} review is ${age} days old`,
        reason: `It should run weekly; nothing has landed since ${day(lastGood.ranAt)}, past twice its interval (${SYSTEM_REVIEW_STALE_DAYS} days).`,
        nextStep:
          type === "security"
            ? "Merge the open “Security: system review” PR if one waits, or run the workflow."
            : "Press Run now. If it won't start, check the project's dial, pause switch and spend caps.",
        failedRunId: null,
        since: lastGood.ranAt,
      };
    }
  }
  return null;
}

function findingsAlert(
  projectId: string,
  state: SystemReviewTypeState,
  ofType: SystemReviewRun[],
  nowMs: number,
): AlertBody | null {
  // A not-applicable or skipped week reviews nothing, so it neither shows nor settles findings: the
  // last run that did review carries them.
  const latest =
    state.latest && reviewed(state.latest) ? state.latest : (ofType.find(reviewed) ?? null);
  if (!latest) return null;
  const cutoff = nowMs - REVIEW_FINDING_ALERT_DAYS * DAY_MS;
  const old = latest.findings
    .filter(serious)
    .map((f) => ({ f, since: firstSeen(f, latest, ofType) }))
    .filter((x) => Date.parse(x.since) < cutoff)
    .sort((a, b) => a.since.localeCompare(b.since));
  const oldest = old[0];
  if (!oldest) return null;
  const label = LABEL[state.type];
  const titles = old.slice(0, TITLES_SHOWN).map((x) => `${x.f.severity}: ${x.f.title}`);
  const more = old.length - titles.length;
  return {
    id: `review:${projectId}:${state.type}:findings`,
    kind: "findings",
    headline: `${plural(old.length, `${label.toLowerCase()} finding`)} open over ${REVIEW_FINDING_ALERT_DAYS} days`,
    reason:
      `${titles.join("; ")}${more > 0 ? `; and ${more} more` : ""}. Oldest reported ${day(oldest.since)}.`.slice(
        0,
        1000,
      ),
    nextStep: "Turn each into a ticket or dismiss it with a reason on the Reviews page.",
    failedRunId: null,
    since: oldest.since,
  };
}

type Clock = () => Date;

/**
 * Every project's review alerts, read once a minute at most (the inbox polls), filtered per
 * caller by `canRead`. A project that can't be read is logged and left out; never throws.
 */
export class SystemReviewAlertsReader {
  private cache: { at: number; alerts: SystemReviewAlert[] } | null = null;
  private inflight: Promise<SystemReviewAlert[]> | null = null;
  /** Bumped by `invalidate`: a load begun before it neither fills the cache nor serves later reads. */
  private generation = 0;

  constructor(
    private readonly deps: {
      tracker: Pick<WorkTracker, "listProjects">;
      store: Pick<SystemReviewStore, "list">;
      runs: Pick<RunStore, "listEndedBetween" | "listActive">;
      now: Clock;
    },
  ) {}

  /** Drops the cached read: after Run now or a finding's decision. */
  invalidate(): void {
    this.generation += 1;
    this.cache = null;
    this.inflight = null;
  }

  async read(canRead?: (projectId: string) => Promise<boolean>): Promise<SystemReviewAlert[]> {
    const all = await this.readAll();
    if (!canRead) return all;
    const ids = [...new Set(all.map((a) => a.projectId))];
    const ok = new Set<string>();
    await Promise.all(ids.map(async (id) => (await canRead(id)) && ok.add(id)));
    return all.filter((a) => ok.has(a.projectId));
  }

  private async readAll(): Promise<SystemReviewAlert[]> {
    const nowMs = this.deps.now().getTime();
    if (this.cache && nowMs - this.cache.at < REVIEW_ALERTS_CACHE_MS) return this.cache.alerts;
    if (this.inflight) return this.inflight;
    const generation = this.generation;
    const loading = this.load(nowMs, generation).finally(() => {
      if (this.inflight === loading) this.inflight = null;
    });
    this.inflight = loading;
    return loading;
  }

  private async load(nowMs: number, generation: number): Promise<SystemReviewAlert[]> {
    let projects: Project[];
    try {
      projects = await this.deps.tracker.listProjects();
    } catch (err) {
      log("projects unreadable", { error: errorText(err) });
      return [];
    }
    const per = await Promise.all(
      projects
        .filter((p) => !projectSkipReason(p))
        .map(async (project) => {
          try {
            return await this.forProject(project, nowMs);
          } catch (err) {
            log("project unreadable", { projectId: project.id, error: errorText(err) });
            return [];
          }
        }),
    );
    const alerts = per.flat();
    if (generation === this.generation) this.cache = { at: nowMs, alerts };
    return alerts;
  }

  private async forProject(project: Project, nowMs: number): Promise<SystemReviewAlert[]> {
    const weeklyOn = LIVE_WEEKLY_REVIEW_TYPES.some((t) => project.systemReviews[t]);
    const [runs, ended, active] = await Promise.all([
      this.deps.store.list(project.id, SYSTEM_REVIEW_LIST_MAX),
      weeklyOn
        ? this.deps.runs.listEndedBetween(
            project.id,
            new Date(nowMs - TASK_LOOKBACK_DAYS * DAY_MS).toISOString(),
            new Date(nowMs).toISOString(),
            TASK_READ_MAX,
          )
        : { runs: [], complete: true },
      weeklyOn ? this.deps.runs.listActive(project.id) : [],
    ]);
    const page = projectSystemReviews(project, runs, nowMs);
    const activeSteps = new Set(
      active.filter((r) => ACTIVE_RUN_STATUSES.includes(r.status)).map((r) => r.step),
    );
    return systemReviewAlerts(project, page, runs, ended.runs, nowMs, activeSteps);
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function log(message: string, fields: object) {
  console.log(
    JSON.stringify({ severity: "ERROR", message, component: "system-review-alerts", ...fields }),
  );
}
