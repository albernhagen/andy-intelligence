import {
  type CriticalBlocker,
  type NeedsYouCause,
  type QuotaStatus,
  type Ticket,
  type WaitingMerge,
} from "@andy/contracts";
import { DEPLOY_FIX_PREFIX, MAIN_FIX_PREFIX } from "./main-fixes";
import { PLATFORM_FIX_PREFIX } from "./platform-fixes";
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
  /** A fix for a red default branch, a failed deploy or a platform fault waits for Andy's merge. */
  | "fix_merge"
  /** A fix ticket for a red default branch, a failed deploy or a platform fault is flagged. */
  | "fix_ticket"
  /** The fix for a red default branch couldn't start (`main_red_fix`). */
  | "main_red_fix"
  /** The fix for a failed deploy couldn't start (`deploy_fix`). */
  | "deploy_fix"
  /** A platform fault fails agent tasks; its fix couldn't start (`platform_fix`). */
  | "platform_fix"
  /** Subscription quota at the pause level. */
  | "quota_paused"
  /** GitHub's API limit for the App used up (AI-917). */
  | "github_limited";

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
    why: "Agent tasks keep failing the same way until the platform is fixed; starting them again won't help.",
    action: "Start fix build",
  },
  quota_paused: {
    title: "Agent work paused for quota",
    why: "Auto-build starts no agent task in any project until usage drops below the pause level.",
    action: "Clear quota idle, if you don't believe the reading",
  },
  github_limited: {
    title: "GitHub's API limit is used up",
    why: "Every GitHub call fails until it resets, so no agent task starts and no PR is read or merged; starts wait in line and run after the reset.",
    action: "How GitHub's limit works",
  },
};

/** GitHub's page on its API limits: what Andy reads beside a `github_limited` row (AI-917). */
export const GITHUB_LIMIT_DOCS =
  "https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api";

/** The Needs-you causes that halt all work: a ticket flagged with one is listed first. */
export const HALTING_TICKET_CAUSES: ReadonlySet<NeedsYouCause> = new Set<NeedsYouCause>([
  "main_red_fix",
  "deploy_fix",
  "platform_fix",
]);

const FIX_PREFIXES = [MAIN_FIX_PREFIX, DEPLOY_FIX_PREFIX, PLATFORM_FIX_PREFIX];
const isFixTitle = (title: string) => FIX_PREFIXES.some((p) => title.startsWith(p));

const isClosed = (t: Partial<Pick<Ticket, "stage" | "archived">>) =>
  t.archived === true || t.stage === "done" || t.stage === "cancelled";

/**
 * The halting cause of a flagged ticket, or null: a halting system cause, or any flag on an open
 * fix ticket for a red default branch, a failed deploy or a platform fault (its failed task too).
 */
export function haltingCauseOf(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason"> &
    Partial<Pick<Ticket, "title" | "stage" | "archived">>,
): HaltingCause | null {
  if (!ticket.needsAttention || isClosed(ticket)) return null;
  const r = ticket.needsYouReason;
  if (r?.kind === "system" && HALTING_TICKET_CAUSES.has(r.cause)) {
    return r.cause as "main_red_fix" | "deploy_fix" | "platform_fix";
  }
  return ticket.title && isFixTitle(ticket.title) ? "fix_ticket" : null;
}

/** Whether a flagged ticket halts all work: listed first, and never Autopilot's to settle. */
export const isHaltingTicket = (ticket: Parameters<typeof haltingCauseOf>[0]) =>
  haltingCauseOf(ticket) !== null;

/** Whether a PR waiting for Andy's merge fixes a red default branch, a failed deploy or the platform. */
export const isHaltingMerge = (m: Pick<WaitingMerge, "ticketTitle">) => isFixTitle(m.ticketTitle);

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
  merges: readonly Pick<WaitingMerge, "ticketTitle" | "prUrl">[];
  /** The subscription's quota; null when not read. */
  quota: Pick<QuotaStatus, "level" | "pausePct" | "windows"> | null;
  /** AI-917: when GitHub's API limit for the App lets calls resume (ISO); null or absent: not limited. */
  gitHubLimitedUntil?: string | null;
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
