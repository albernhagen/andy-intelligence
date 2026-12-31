import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  DigestSettings,
  DigestSettingsPatch,
  type CriticalBlocker,
  WorkTrackerError,
  type DependencyAlerts,
  type DigestAutopilot,
  type EventActor,
  type SystemReviewAlert,
  type SystemReviewSummary,
  type Ticket,
  type WaitingEpicBreakdown,
  type WaitingMerge,
  type WhatChanged,
} from "@andy/contracts";
import {
  DIGEST_SECTION_MAX,
  inboxCards,
  withoutCovered,
  isHaltingMerge,
  needsYouLine,
  needsYouWeekCauseLines,
  needsYouWeekCounts,
  needsYouWeekHeadline,
  renderWhatChangedLines,
  summaryGrowthLines,
  requireCan,
  type DailyDigest,
  type DigestItem,
  type NeedsYou,
  type NeedsYouWeek,
} from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * The daily Needs-you digest (AI-558, ADR-0211): what goes in it, read from the same sources as
 * the inbox and MCP `list_needs_me`, and its settings routes. The rules (when, caps, wording) are
 * `DailyDigest` in `@andy/domain`.
 */

/** Where each waiting thing comes from: the services the inbox reads. */
export interface DigestSources {
  tracker: {
    listProjects(): Promise<
      readonly {
        id: string;
        key: string;
        archived?: boolean;
      }[]
    >;
  };
  needsYou: () => Promise<NeedsYou>;
  breakdowns: () => Promise<readonly WaitingEpicBreakdown[]>;
  merges: () => Promise<{ merges: readonly WaitingMerge[] }>;
  /** Read only: never the bump-starting read (AI-518). */
  alerts: () => Promise<Pick<DependencyAlerts, "groups">>;
  /** Stale, failed or long-open review rows (AI-591); absent: none. */
  systemReviews?: () => Promise<readonly SystemReviewAlert[]>;
  /** Weekly summaries no sent digest has named yet (AI-593); absent: none. */
  summaries?: () => Promise<
    readonly { projectId: string; projectKey: string; summary: SystemReviewSummary }[]
  >;
  /** A project's product and tech changes over the last 7 days (AI-784); absent: none. */
  weekChanges?: (projectId: string) => Promise<WhatChanged>;
  /** A project's changes over the 24 hours before this run (AI-794); absent: none. */
  dayChanges?: (projectId: string) => Promise<WhatChanged>;
  /** Halting blockers with no row of their own (AI-901), given the merges read; absent: none. */
  blockers?: (merges: readonly WaitingMerge[]) => Promise<readonly CriticalBlocker[]>;
  /** A project's Autopilot choices in the last 24 hours (AI-721); absent: none. */
  autopilot?: (projectId: string) => Promise<readonly DigestAutopilot[]>;
  /** A project's weekly Needs-you report on the report day, else null (AI-864); absent: none. */
  needsYouWeek?: (projectId: string) => Promise<NeedsYouWeek | null>;
}

/** Product and tech entries the weekly summary names; the rest are counted (AI-784). */
const WEEK_CHANGES_SHOWN = 3;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** AI-647: a ticket's or epic's link opens the chat drawer on it; nothing sends until Andy does. */
const CHAT = "?chat=1";

/** A line per hand check (AI-1511), as many as a section names; the rest are counted. */
function stepLines(tickets: readonly Ticket[]): string[] {
  const more = tickets.length - DIGEST_SECTION_MAX;
  return [
    ...tickets.slice(0, DIGEST_SECTION_MAX).map((t) => `${t.key}: ${t.title}`),
    ...(more > 0 ? [`and ${more} more`] : []),
  ];
}

/**
 * Everything waiting on Andy now, each linked to where he settles it. A source that fails is left
 * out (logged), so one broken reader never stops the digest.
 */
export async function readDigestItems(s: DigestSources, appUrl: string): Promise<DigestItem[]> {
  const projects = (await s.tracker.listProjects()).filter((p) => !p.archived);
  const keyOf = new Map(projects.map((p) => [p.id, p.key]));
  const key = (id: string) => keyOf.get(id) ?? id.toUpperCase();
  const at = (projectId: string, path: string) =>
    `${appUrl}/p/${encodeURIComponent(projectId)}${path}`;
  const settle = async <T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await read();
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "daily digest: a source was left out",
          component: "notify-digest",
          source: what,
          error: String(err),
        }),
      );
      return fallback;
    }
  };

  const autopilotOf = s.autopilot;
  const weekOf = s.needsYouWeek;
  const dayChangesOf = s.dayChanges;
  const [inbox, breakdowns, merges, alerts, systemReviews, summaries, choices, weeks, dayChanges] =
    await Promise.all([
      settle("needs-you", s.needsYou, null),
      settle("breakdowns", s.breakdowns, []),
      settle("merges", s.merges, { merges: [] }),
      settle("alerts", s.alerts, { groups: [] }),
      settle(
        "system-reviews",
        s.systemReviews ?? (() => Promise.resolve([])),
        [] as readonly SystemReviewAlert[],
      ),
      settle("summaries", s.summaries ?? (() => Promise.resolve([])), []),
      // AI-721: one log read per project; a project whose log fails is left out.
      Promise.all(
        projects.map(async (p) => ({
          p,
          entries: autopilotOf
            ? await settle(`autopilot ${p.id}`, () => autopilotOf(p.id), [])
            : [],
        })),
      ),
      // AI-864: one report per project on the report day; a project whose read fails is left out.
      Promise.all(
        projects.map(async (p) => ({
          p,
          week: weekOf ? await settle(`needs-you-week ${p.id}`, () => weekOf(p.id), null) : null,
        })),
      ),
      // AI-794: one read per project; a project whose read fails is left out, with a warning.
      Promise.all(
        projects.map(async (p) => ({
          p,
          changes: dayChangesOf
            ? await settle(`day changes ${p.id}`, () => dayChangesOf(p.id), null)
            : null,
        })),
      ),
    ]);

  const items: DigestItem[] = [];
  // AI-901: blockers that stop all work, listed first (their section leads the digest).
  const readBlockers = s.blockers;
  const blockers = readBlockers
    ? await settle("blockers", () => readBlockers(merges.merges), [] as readonly CriticalBlocker[])
    : [];
  for (const b of blockers) {
    const project = b.projectId ? key(b.projectId) : "All";
    items.push({
      kind: "blocker",
      project,
      label: b.title,
      line: `${b.why}${b.detail ? ` ${b.detail}` : ""}`,
      // A blocker's own row in the inbox, where its link or button is.
      link: `${appUrl}/all/inbox?item=${encodeURIComponent(b.id)}`,
      rowId: b.id,
    });
  }
  for (const w of breakdowns) {
    const drafted = w.breakdown.proposal.tickets.length;
    const asked = w.breakdown.proposal.questions.length;
    items.push({
      kind: "breakdown",
      project: w.projectKey,
      label: `${w.epicKey}: ${w.epicTitle}`,
      line: `Breakdown waiting: ${plural(drafted, "drafted ticket")}${asked ? `, ${plural(asked, "question")}` : ""} to approve or send back`,
      link: at(w.projectId, `/t/${encodeURIComponent(w.epicKey)}${CHAT}`),
    });
  }
  if (inbox) {
    // AI-1066: a ticket a project stalled row covers is listed under that row only.
    for (const card of inboxCards(withoutCovered(inbox, blockers)).active) {
      const t = card.ticket;
      if (!t) continue;
      const { rollout, handChecks } = card;
      items.push({
        kind: "ticket",
        project: key(card.projectId),
        label: `${t.key}: ${t.title}`,
        line: needsYouLine(card.questions, t),
        group: card.group,
        rowId: card.ticketId,
        link: at(card.projectId, `/t/${encodeURIComponent(t.key)}${CHAT}`),
        // AI-1058: one item per platform rollout, a line per project, linked to its inbox row.
        ...(rollout
          ? {
              label: rollout.title,
              line: `${rollout.projects.length} projects need you for this platform change`,
              details: rollout.projects.map(
                (p) => `${key(p.projectId)}${p.ticketKey ? ` ${p.ticketKey}` : ""}: ${p.cause}`,
              ),
              link: `${appUrl}/all/inbox?item=${encodeURIComponent(card.ticketId)}`,
            }
          : {}),
        // AI-1511: one item for a project's hand checks, a line per step, linked to its inbox row.
        ...(handChecks
          ? {
              label: handChecks.title,
              line: handChecks.line,
              details: stepLines(handChecks.tickets),
              link: `${appUrl}/all/inbox?item=${encodeURIComponent(card.ticketId)}`,
            }
          : {}),
      });
    }
  }
  for (const a of systemReviews) {
    items.push({
      kind: "system-review",
      project: a.projectKey,
      label: a.headline,
      line: a.nextStep,
      rowId: a.id,
      // `href` is `/p/<project>/reviews#review-<type>`: its row on the Reviews page.
      link: `${appUrl}${a.href}`,
    });
  }
  // AI-784: each summary carries its week's product and tech changes, three of each.
  const weekChangesOf = s.weekChanges;
  const changes = await Promise.all(
    summaries.map(async ({ projectId }) =>
      weekChangesOf
        ? settle(`week changes ${projectId}`, () => weekChangesOf(projectId), null)
        : null,
    ),
  );
  for (const [i, { projectId, projectKey, summary }] of summaries.entries()) {
    const week = changes[i];
    // AI-1361: the summary's own product and architecture lines lead when it has them.
    const growth = summaryGrowthLines(summary);
    items.push({
      kind: "summary",
      project: projectKey,
      label: `Week of ${summary.week}, health: ${summary.health ?? "unknown"}`,
      line: summary.headline ?? "This week's state of the system is written",
      link: at(projectId, "/reviews#summary"),
      summary: { projectId, week: summary.week },
      ...(growth.length
        ? { extra: growth }
        : week
          ? { extra: renderWhatChangedLines(week, WEEK_CHANGES_SHOWN) }
          : {}),
    });
  }
  for (const { p, entries } of choices) {
    for (const e of entries) {
      items.push({
        kind: "autopilot",
        project: p.key,
        label: `${e.what}: ${e.subject}`,
        line: `${e.reason}${e.undone ? " (you undid it)" : ""}`,
        link: `${appUrl}${e.href}`,
        ...(e.undone ? {} : { undo: `${appUrl}${e.undoHref}` }),
      });
    }
  }
  for (const { p, week } of weeks) {
    // Nothing raised this week or last: nothing to report.
    if (!week || week.thisWeek.total + week.lastWeek.total === 0) continue;
    items.push({
      kind: "needs-you-week",
      project: p.key,
      label: needsYouWeekHeadline(week),
      line: needsYouWeekCounts(week),
      details: needsYouWeekCauseLines(week),
      link: at(p.id, "/inbox"),
    });
  }
  for (const { p, changes } of dayChanges) {
    if (!changes || changes.product.length + changes.tech.length === 0) continue;
    items.push({
      kind: "changes",
      project: p.key,
      label: "What changed",
      line: `${plural(changes.product.length, "product change")}, ${plural(changes.tech.length, "tech change")}`,
      // Insights' State view, where What changed is the first card (AI-784).
      link: at(p.id, "/insights"),
      extra: renderWhatChangedLines({ ...changes, drift: [] }, WEEK_CHANGES_SHOWN),
    });
  }
  // AI-979: two or more PRs waiting: how many, linked to the merge group, where Merge all is.
  if (merges.merges.length >= 2) {
    items.push({
      kind: "merge",
      project: "All",
      label: `${merges.merges.length} PRs wait for your merge`,
      line: "Merge all in the inbox merges the green ones in one click",
      link: `${appUrl}/all/inbox#needs-you-merge`,
    });
  }
  for (const m of merges.merges) {
    items.push({
      kind: "merge",
      project: key(m.projectId),
      label: `${m.ticketKey}: ${m.ticketTitle}`,
      line: `PR #${m.prNumber} is clean and waits for your merge`,
      link: at(m.projectId, `/t/${encodeURIComponent(m.ticketKey)}${CHAT}`),
      ...(isHaltingMerge(m) ? { group: "critical" as const } : {}),
    });
  }
  for (const g of alerts.groups) {
    items.push({
      kind: "alert",
      project: key(g.projectId),
      label: `${g.repo}: ${g.packageName}`,
      line: `${g.headline}. ${g.nextStep}`,
      link: at(g.projectId, "/inbox"),
    });
  }
  return items;
}

export const DigestStatusSchema = DigestSettings.extend({
  timeZone: z.string(),
  nextAt: z.string().nullable(),
}).openapi("DigestStatus");

const ErrorBody = z.object({ error: z.string() });
const NOT_CONFIGURED =
  "email is not configured, so there is no digest (runbook email-notifications.md)";

const patchRoute = createRoute({
  security: [{ bearer: [] }],
  method: "patch",
  path: "/api/notify/email/digest",
  request: {
    body: { content: { "application/json": { schema: DigestSettingsPatch } }, required: true },
  },
  responses: {
    200: {
      content: { "application/json": { schema: DigestStatusSchema } },
      description: "The daily digest's settings and next send time",
    },
    409: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Email is not configured",
    },
  },
});

const SendNowResult = z
  .object({
    sent: z.boolean(),
    items: z.number().int().min(0),
    /** Why nothing was sent: nothing is waiting. */
    reason: z.string().nullable(),
  })
  .openapi("DigestSendResult");

const sendRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/notify/email/digest/send",
  responses: {
    200: {
      content: { "application/json": { schema: SendNowResult } },
      description: "The digest went out now, or nothing was waiting",
    },
    409: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Email is not configured",
    },
    502: {
      content: { "application/json": { schema: ErrorBody } },
      description: "The email provider refused the send",
    },
  },
});

/** The one rule for PATCH …/digest and MCP `set_setting` `dailyDigest`. */
export async function updateDigest(
  digest: DailyDigest | null,
  patch: z.infer<typeof DigestSettingsPatch>,
  by: EventActor,
) {
  requireCan(by, "change_email_settings", null);
  if (!digest) throw new WorkTrackerError("conflict", NOT_CONFIGURED);
  return digest.update(patch, by);
}

/** The one rule for POST …/digest/send and MCP `send_digest_now`. */
export async function sendDigestNow(
  digest: DailyDigest | null,
  by: EventActor,
): Promise<
  | { ok: true; result: z.infer<typeof SendNowResult> }
  | { ok: false; status: 409 | 502; error: string }
> {
  requireCan(by, "send_test_email", null);
  if (!digest) return { ok: false, status: 409, error: NOT_CONFIGURED };
  try {
    const out = await digest.sendNow(by);
    return out.sent
      ? { ok: true, result: { sent: true, items: out.items, reason: null } }
      : { ok: true, result: { sent: false, items: 0, reason: out.reason } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 502, error: `digest not sent: ${message}` };
  }
}

export function registerDigestRoutes(app: OpenAPIHono<AuthEnv>, digest: DailyDigest | null) {
  app.openapi(patchRoute, async (c) => {
    const by = actorOf(c.get("identity"));
    requireCan(by, "change_email_settings", null);
    if (!digest) return c.json({ error: NOT_CONFIGURED }, 409);
    const status = await updateDigest(digest, c.req.valid("json"), by);
    return c.json(status, 200);
  });
  app.openapi(sendRoute, async (c) => {
    const out = await sendDigestNow(digest, actorOf(c.get("identity")));
    if (out.ok) return c.json(out.result, 200);
    return out.status === 409
      ? c.json({ error: out.error }, 409)
      : c.json({ error: out.error }, 502);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerDigestRoutes(app, s.dailyDigest ?? null);
