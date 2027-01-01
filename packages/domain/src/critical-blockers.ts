import {
  CRITICAL_COVERS_MAX,
  LADDER_STEPS,
  ladderOf,
  type CriticalBlocker,
  type LadderStep,
  type NeedsYouCause,
  type QuotaStatus,
  type Stall,
  type Ticket,
  type WaitingMerge,
} from "@andy/contracts";
import { DEPLOY_FIX_PREFIX, MAIN_FIX_PREFIX } from "./main-fixes";
import { WIDE_PLATFORM_FIX_PREFIX } from "./platform-fix-waiters";
import type { MergeHold } from "./merge-holds";

/**
 * Blockers that stop all work (AI-901, ADR-0299). Andy (Dec 13): "a critical 'needs me' section
 * for any blocker that halts all progress (e.g. if main is red and a fix needs my review and
 * merge)". Every halting cause is in `HALTING_CAUSES`, each with why it stops everything. They
 * are listed first in Needs-you (group `critical`, "Blocking all work"), in the web header's
 * banner, first in the daily digest, and emailed at once (`CriticalNotices`). Autopilot never
 * settles one (`isHaltingTicket` keeps them out of its rules).
 */
export type HaltingCause =
  /** A repo's default branch is red past the hold cap: every merge into it is held. */
  | "main_red"
  /** A fix for a red default branch, a failed deploy or a wide platform fault waits for Andy's merge. */
  | "fix_merge"
  /** A fix ticket for a red default branch, a failed deploy or a wide platform fault is flagged. */
  | "fix_ticket"
  /** The fix for a red default branch couldn't start (`main_red_fix`). */
  | "main_red_fix"
  /** The fix for a failed deploy couldn't start (`deploy_fix`). */
  | "deploy_fix"
  /** A platform fault holds several tickets (AI-1460); its fix couldn't start (`platform_fix`). */
  | "platform_fix"
  /** Subscription quota at the pause level. */
  | "quota_paused"
  /** GitHub's API limit for the App used up (AI-917). */
  | "github_limited"
  /** AI-1066, AI-1460: the repair ladder finished on a stalled PR and the project itself stopped. */
  | "project_stalled";

export interface HaltingCauseRule {
  title: string;
  /** Why it stops all work, in one sentence Andy reads beside it. */
  why: string;
  /**
   * What settles it: the button or link its row offers. A ticket's is its cause's own
   * (`CAUSE_RULES`), a merge's is Merge; a row of its own links `href` with this label.
   */
  action: string;
}

/**
 * The one list of halting causes (AI-901). A new one adds a row here, then the code that finds
 * it: a Needs-you cause joins `HALTING_TICKET_CAUSES`; a row of its own, `criticalBlockers`.
 */
export const HALTING_CAUSES: Record<HaltingCause, HaltingCauseRule> = {
  main_red: {
    title: "Default branch is red",
    why: "Every merge into this repo is held until its checks pass, so no finished work lands.",
    action: "Open its failing checks",
  },
  fix_merge: {
    title: "Fix waits for your merge",
    why: "It fixes a red default branch, a failed deploy or a platform fault: work stays stopped until it lands, and only you can merge it.",
    action: "Merge the fix",
  },
  fix_ticket: {
    title: "Fix needs you",
    why: "It fixes a red default branch, a failed deploy or a platform fault: work stays stopped until it lands.",
    action: "Open the fix ticket",
  },
  main_red_fix: {
    title: "Fix for a red default branch couldn't start",
    why: "Every merge into the repo stays held, and no fix is being built.",
    action: "Start fix build",
  },
  deploy_fix: {
    title: "Fix for a failed deploy couldn't start",
    why: "Nothing merged since the failure reaches users, and no fix is being built.",
    action: "Start fix build",
  },
  platform_fix: {
    title: "Platform fault stops agent tasks",
    why: "Several tickets wait on this fix: their tasks keep failing the same way until the platform is fixed.",
    action: "Start fix build",
  },
  quota_paused: {
    title: "Agent work paused for quota",
    why: "Every project that can start work is at its pause level, so none starts an agent task until usage drops below it.",
    action: "Clear quota idle, if you don't believe the reading",
  },
  github_limited: {
    title: "GitHub's API limit is used up",
    why: "Every GitHub call fails until it resets, so no agent task starts and no PR is read or merged; starts wait in line and run after the reset.",
    action: "How GitHub's limit works",
  },
  project_stalled: {
    title: "Project stalled",
    why: "Nothing started or merged here in 24 hours, and every repair step on its stalled PRs is used up; it tries nothing more on them until you settle them.",
    action: "Open the oldest stalled ticket",
  },
};

/** GitHub's page on its API limits: what Andy reads beside a `github_limited` row (AI-917). */
export const GITHUB_LIMIT_DOCS =
  "https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api";

/**
 * The Needs-you causes that halt all work: a ticket flagged with one is listed first.
 * `platform_fix` halts only on a fix several tickets wait on (`haltingCauseOf`, AI-1460).
 */
export const HALTING_TICKET_CAUSES: ReadonlySet<NeedsYouCause> = new Set<NeedsYouCause>([
  "main_red_fix",
  "deploy_fix",
  "platform_fix",
]);

// AI-1460: a platform fix one ticket waits on stops that ticket, not all work: an ordinary row.
const FIX_PREFIXES = [MAIN_FIX_PREFIX, DEPLOY_FIX_PREFIX, WIDE_PLATFORM_FIX_PREFIX];
const isFixTitle = (title: string) => FIX_PREFIXES.some((p) => title.startsWith(p));

const isClosed = (t: Partial<Pick<Ticket, "stage" | "archived">>) =>
  t.archived === true || t.stage === "done" || t.stage === "cancelled";

/**
 * The halting cause of a flagged ticket, or null: a halting system cause, or any flag on an open
 * fix ticket for a red default branch, a failed deploy or a platform fault several tickets wait on
 * (its failed task too). A `platform_fix` flag on a fix fewer tickets wait on is an ordinary row.
 */
export function haltingCauseOf(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason"> &
    Partial<Pick<Ticket, "title" | "stage" | "archived">>,
): HaltingCause | null {
  if (!ticket.needsAttention || isClosed(ticket)) return null;
  const r = ticket.needsYouReason;
  const wide = ticket.title?.startsWith(WIDE_PLATFORM_FIX_PREFIX) === true;
  if (
    r?.kind === "system" &&
    HALTING_TICKET_CAUSES.has(r.cause) &&
    (r.cause !== "platform_fix" || wide)
  ) {
    return r.cause as "main_red_fix" | "deploy_fix" | "platform_fix";
  }
  return ticket.title && isFixTitle(ticket.title) ? "fix_ticket" : null;
}

/** Whether a flagged ticket halts all work: listed first, and never Autopilot's to settle. */
export const isHaltingTicket = (ticket: Parameters<typeof haltingCauseOf>[0]) =>
  haltingCauseOf(ticket) !== null;

/** Whether a To merge row is Andy's to merge now, not one being updated from main (AI-1578). */
export const isReadyMerge = (m: Pick<WaitingMerge, "state">) => m.state !== "updating";

/** Whether a PR waiting for Andy's merge fixes a red default branch, a failed deploy or a wide platform fault. */
export const isHaltingMerge = (m: Pick<WaitingMerge, "ticketTitle" | "state">) =>
  isReadyMerge(m) && isFixTitle(m.ticketTitle);

/** `owner/repo` of a PR's URL on the code host; null when it isn't one. */
export function repoOfPrUrl(url: string): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/pull\/\d+/.exec(
    url,
  );
  return m?.[1]?.toLowerCase() ?? null;
}

/** Most rows one read returns: one per held repo (≤20 read a project), quota and GitHub's limit. */
const CRITICAL_BLOCKERS_MAX = 25;

export interface CriticalFacts {
  /** Merge holds per project (`MergeHoldReader.forRepos`); only `raised` ones halt. */
  holds: readonly { projectId: string; hold: MergeHold; checksUrl: string }[];
  /** PRs waiting for Andy's merge: a held repo with a fix PR waiting is that PR's row instead. */
  merges: readonly Pick<WaitingMerge, "ticketTitle" | "prUrl" | "state">[];
  /** The subscription's quota; null when not read. */
  quota: Pick<QuotaStatus, "level" | "pausePct" | "windows"> | null;
  /** AI-917: when GitHub's API limit for the App lets calls resume (ISO); null or absent: not limited. */
  gitHubLimitedUntil?: string | null;
  /**
   * AI-1066: open stall records (`StallStore.listOpen`) of the projects that stopped (AI-1460: the
   * reader leaves out a project that started or merged something in 24 hours); absent: none read.
   */
  stalls?: readonly Stall[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The halting blockers with no ticket or merge row of their own, in the order to settle them:
 * held repos first (a fix PR waiting stands in for its repo's row), then quota. Pure.
 */
export function criticalBlockers(f: CriticalFacts): CriticalBlocker[] {
  const fixing = new Set(
    f.merges.filter(isHaltingMerge).flatMap((m) => repoOfPrUrl(m.prUrl) ?? []),
  );
  const out: CriticalBlocker[] = [];
  const seen = new Set<string>();
  for (const { projectId, hold, checksUrl } of f.holds) {
    const repo = hold.repo.toLowerCase();
    if (!hold.raised || fixing.has(repo) || seen.has(repo)) continue;
    seen.add(repo);
    const failing = hold.checks.length > 0 ? hold.checks.join(", ") : "a required check";
    out.push({
      id: `main_red:${repo}`,
      cause: "main_red",
      projectId,
      title: `${HALTING_CAUSES.main_red.title}: ${hold.repo}`,
      why: HALTING_CAUSES.main_red.why,
      detail: `Failing: ${failing}. ${plural(hold.waiting, "PR")} wait to merge.`,
      href: checksUrl,
      linkLabel: HALTING_CAUSES.main_red.action,
      since: hold.since,
    });
  }
  if (f.quota?.level === "pause") {
    const paused = f.quota.windows.filter((w) => w.level === "pause");
    const resets = paused
      .map((w) => w.resetsAt)
      .filter((r): r is string => r !== null)
      .sort();
    out.push({
      id: "quota_paused",
      cause: "quota_paused",
      projectId: null,
      title: HALTING_CAUSES.quota_paused.title,
      why: HALTING_CAUSES.quota_paused.why,
      detail: [
        `Usage at or past ${f.quota.pausePct}%`,
        resets[0] ? `resets at ${resets[0]}` : null,
        "clear the reading if you don't believe it",
      ]
        .filter(Boolean)
        .join("; "),
      href: "/all/inbox?item=quota_paused",
      linkLabel: HALTING_CAUSES.quota_paused.action,
      since: null,
    });
  }
  // After quota and GitHub-limit rows, which stop every project: the cap below cuts stalls first.
  out.push(...projectStalls(f.stalls ?? []));
  if (f.gitHubLimitedUntil) {
    out.unshift({
      id: "github_limited",
      cause: "github_limited",
      projectId: null,
      title: HALTING_CAUSES.github_limited.title,
      why: HALTING_CAUSES.github_limited.why,
      detail: `It resets at ${f.gitHubLimitedUntil.slice(11, 16)} UTC. Nothing to do: queued starts and auto-build go on by themselves then.`,
      href: GITHUB_LIMIT_DOCS,
      linkLabel: HALTING_CAUSES.github_limited.action,
      since: null,
    });
  }
  return out.slice(0, CRITICAL_BLOCKERS_MAX);
}

/** How each repair ladder step is named in a project stalled row (AI-1066). */
export const LADDER_STEP_WORDS: Record<LadderStep, string> = {
  update_from_main: "update from main",
  fix: "fix task",
  fresh_build: "fresh build",
  release_lease: "file lease release",
};

/** Flag causes a project stalled row stands in for on the tickets it covers (AI-1066). */
export const COVERED_CAUSES: ReadonlySet<NeedsYouCause> = new Set<NeedsYouCause>([
  "fix_cap",
  "stalled",
]);

/**
 * Whether the repair ladder finished on this open PR stall: every step ran (`ladderDone` in
 * `stall-ladder.ts`) and nothing moved.
 */
export const isStuckPrStall = (s: Stall): boolean =>
  s.open && s.prNumber !== null && (ladderOf(s)?.rungs.length ?? 0) >= LADDER_STEPS.length;

/**
 * AI-1066: one `project_stalled` row per project with an open PR stall the repair ladder finished
 * (every step ran, the stall is still open: nothing restarted work). It names the oldest such
 * stall, the steps tried on it and their outcomes, and covers the ticket of every such stall in
 * the project, so their `fix_cap` and `stalled` rows give way to it. Its id is the project's alone,
 * so it is emailed once while the project stays stalled; the stall check closes the stalls when
 * work restarts, and the row goes with them.
 */
export function projectStalls(stalls: readonly Stall[]): CriticalBlocker[] {
  const byProject = new Map<string, Stall[]>();
  for (const s of stalls) {
    if (!s.open) continue;
    byProject.set(s.projectId, [...(byProject.get(s.projectId) ?? []), s]);
  }
  const out: CriticalBlocker[] = [];
  for (const [projectId, open] of byProject) {
    const done = open
      .filter(isStuckPrStall)
      .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt));
    const first = done[0];
    if (!first) continue;
    const rungs = ladderOf(first)?.rungs ?? [];
    const tried = rungs.map((r) => `${LADDER_STEP_WORDS[r.step]} ${r.outcome}`).join(", ");
    const keys = [...new Set(done.map((s) => s.ticketKey))].sort();
    const shown = keys.slice(0, 5).join(", ");
    const more = keys.length > 5 ? ` and ${keys.length - 5} more` : "";
    const rule = HALTING_CAUSES.project_stalled;
    out.push({
      id: `project_stalled:${projectId}`,
      cause: "project_stalled",
      projectId,
      title: `${rule.title}: ${plural(done.length, "PR")} the repair steps couldn't move`,
      why: rule.why,
      detail: `Stalled: ${shown}${more}. Tried on ${first.ticketKey} (PR #${first.prNumber}): ${tried}.`,
      href: `/p/${encodeURIComponent(projectId)}/t/${encodeURIComponent(first.ticketKey)}`,
      linkLabel: rule.action,
      since: rungs.at(-1)?.at ?? first.firstSeenAt,
      // Only stalls the ladder finished: a part-way or PR-less stall keeps its own row and plan.
      covers: done.map((s) => s.ticketId).slice(0, CRITICAL_COVERS_MAX),
    });
  }
  return out;
}

/**
 * The inbox without the flagged tickets a blocker row stands in for (AI-1066): a ticket a
 * `project_stalled` row covers drops out while its flag is `fix_cap` or `stalled`. Its open
 * questions stay. When the row clears, those tickets show again.
 */
export function withoutCovered<T extends { tickets: readonly Ticket[] }>(
  inbox: T,
  blockers: readonly Pick<CriticalBlocker, "covers">[],
): T {
  const covered = new Set(blockers.flatMap((b) => b.covers ?? []));
  if (covered.size === 0) return inbox;
  const hidden = (t: Ticket) => {
    const r = t.needsYouReason;
    return covered.has(t.id) && r?.kind === "system" && COVERED_CAUSES.has(r.cause);
  };
  return { ...inbox, tickets: inbox.tickets.filter((t) => !hidden(t)) };
}
