import {
  ConfigChange,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryConfigChangeStore,
  InMemoryMilestoneStore,
  InMemoryEpicBreakdownStore,
  InMemoryTaskEvalStore,
  InMemoryIdeaReviewStore,
  InMemoryImproveRunStore,
  InMemoryProjectLogoStore,
  InMemoryReleaseNoteStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  InMemoryRunStore,
  InMemorySystemReviewStore,
  InMemorySystemReviewSummaryStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import type { NewTicket, Stage, SystemReviewRun, SystemReviewSummary } from "@andy/contracts";
import { TicketService, buildReleaseNote, rankBetween, syncEpicStages, weekOf } from "@andy/domain";
import { createApp, ownerOnlyAccess } from "@andy/api/app";
import { E2E_TOKEN } from "./token";

/** A fixed clock, so history timestamps (and the screenshots) never change. */
const NOW = new Date("2026-11-04T15:00:00.000Z");

/** AI-392's favicon, as a project would upload it (AI-393). */
const AI_LOGO =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><style>.p{stroke:#1b1f29}.w{stroke:#5252d8}@media (prefers-color-scheme:dark){.p{stroke:#e9ebf1}.w{stroke:#6d74f5}}</style><path d="M3 22 L12 4.5 L21 22" fill="none" class="p" stroke-width="3"/><path d="M6.8 16.2 Q9.4 13.6 12 16.2 T17.2 16.2" fill="none" class="w" stroke-width="2.4" stroke-linecap="round"/></svg>';

const ready = {
  acceptanceCriteria: ["When Andy opens the app, the system shall show the project picker."],
  size: "M" as const,
  sizeReason: "A layout, routes and a CI job.",
};

/**
 * The real API (createApp) over in-memory fakes, seeded with two projects, tickets across the
 * stages and open questions. Served by e2e/vite.config.ts for the Playwright screenshot checks.
 */
export async function createFakeApp() {
  const tracker = new InMemoryWorkTracker(() => NOW);
  const runs = new InMemoryRunStore(() => NOW);
  // Seeds write as the app does (ADR-0164): an epic's stage follows its tickets.
  const service = new TicketService(syncEpicStages(tracker));
  await tracker.createProject({
    name: "Andy Intelligence",
    key: "AI",
    repos: ["albernhagen/andy-intelligence"],
  });
  await tracker.createProject({ name: "Ops", key: "OPS" });
  // Seeded like projects stored before auto-plan (AI-546): off, so opening the inbox or the
  // roadmap starts no drafts and the screens stay as seeded.
  for (const id of ["ai", "ops"]) await tracker.updateProject(id, { autoPlan: false });
  // AI-393: AI has its A-peak mark as an uploaded logo; OPS shows the default key tile.
  const projectLogos = new InMemoryProjectLogoStore();
  await projectLogos.put({
    projectId: "ai",
    format: "svg",
    data: AI_LOGO,
    updatedAt: NOW.toISOString(),
    updatedBy: "user:andy",
  });
  await tracker.updateProject("ai", { logoUpdatedAt: NOW.toISOString() });

  const feature = (title: string, body = "") => ({ type: "feature" as const, title, body });
  const shell = await service.create(
    "ai",
    {
      ...feature(
        "Design source and app shell",
        [
          "Picking a project should feel like picking a tenant.",
          "",
          "## Shape",
          "",
          "- One **shell** on every screen, with the project picker",
          "- Tokens in `index.css`; see [the design source](https://github.com/albernhagen/andy-intelligence/blob/main/apps/web/design.md)",
        ].join("\n"),
      ),
      ...ready,
      outOfScope: ["Dashboards", "Command palette"],
      touches: ["apps/web/src/components/AppShell.tsx", "apps/web/design.md"],
    },
    "andy",
  );
  await service.move("ai", shell.id, "ready", "andy");
  await service.move("ai", shell.id, "in_progress", "system");
  await tracker.linkPullRequest(
    "ai",
    shell.id,
    { number: 72, url: "https://github.com/albernhagen/andy-intelligence/pull/72", state: "open" },
    "system",
  );
  await service.comment("ai", shell.id, "Screenshots look right. **Ship it** after CI.", "andy");

  const drop = await service.create(
    "ai",
    {
      type: "bug",
      title: "Dropping a card opens the ticket",
      body: "Releasing a dragged card navigates to it.",
      ...ready,
      size: "S",
    },
    "andy",
  );
  await service.move("ai", drop.id, "ready", "andy");
  await service.move("ai", drop.id, "in_progress", "system");
  await service.move("ai", drop.id, "ready_for_review", "andy");
  // AI-388: the PR's link from GitHub's event, so the ticket panel offers Merge.
  await tracker.linkPullRequest(
    "ai",
    drop.id,
    { number: 74, url: "https://github.com/albernhagen/andy-intelligence/pull/74", state: "open" },
    "system",
  );
  // AI-218: its PR is clean but touches a kept path, so it waits for Andy's merge in Needs-you.
  const dropBuild = await runs.create({
    projectId: "ai",
    ticketId: drop.id,
    step: "build",
    route,
    tier: null,
  });
  await runs.update(
    dropBuild.id,
    {
      status: "succeeded",
      startedAt: NOW.toISOString(),
      endedAt: NOW.toISOString(),
      links: { pullRequest: "https://github.com/albernhagen/andy-intelligence/pull/74" },
      mergeMode: "all-clean",
      mergeVerdict: "wait",
      verdictReasons: ["kept_path"],
    },
    ["queued"],
  );

  const panel = await service.create("ai", feature("Story side panel"), "andy");
  await service.ask("ai", panel.id, { text: "Should Esc close the panel?" }, "agent");
  const palette = await service.create(
    "ai",
    { type: "chore", title: "Command palette", body: "" },
    "andy",
  );
  const model = await service.create(
    "ai",
    { ...feature("Ticket model v2", "Shortcut-style types and fields."), ...ready },
    "andy",
  );
  await service.move("ai", model.id, "ready", "andy");

  await seedBoardMarkers(service, tracker, runs, { panel: panel.id, palette: palette.id, model });

  // OPS: a busy inbox (AI-30): four tickets, five questions, one stale.
  const backups = await service.create(
    "ops",
    { type: "chore", title: "Nightly backups", body: "" },
    "andy",
  );
  await service.ask(
    "ops",
    backups.id,
    {
      text: "Keep backups for 7 or 30 days?",
      options: ["7 days", "30 days"],
      suggestedAnswer: "30 days",
      assumptions: ["Backups go to the bucket used today."],
    },
    "agent",
  );
  const key = await service.create(
    "ops",
    {
      type: "chore",
      title: "Rotate the deploy key",
      body: "The deploy key has never been rotated.",
      acceptanceCriteria: ["Done when the key rotates on a schedule."],
      size: "S",
      sizeReason: "One scheduled job.",
    },
    "andy",
  );
  await service.ask(
    "ops",
    key.id,
    {
      text: "Rotate every 90 days or on every release?",
      options: ["Every 90 days", "Every release"],
      suggestedAnswer: "Every 90 days",
      assumptions: ["Only CI uses the key."],
      urgency: "high",
    },
    "agent",
  );
  await service.ask(
    "ops",
    key.id,
    {
      text: "Who gets the alert when a rotation fails?",
      options: ["Andy", "Nobody"],
      suggestedAnswer: "Andy",
    },
    "agent",
  );
  const alerts = await service.create(
    "ops",
    {
      type: "bug",
      title: "Alert e-mails arrive twice",
      body: "Every alert sends two e-mails.",
      ...ready,
      size: "S",
    },
    "andy",
  );
  await service.move("ops", alerts.id, "ready", "andy");
  await service.move("ops", alerts.id, "in_progress", "system");
  await service.ask(
    "ops",
    alerts.id,
    { text: "Can the old alert rule be deleted?", options: ["Yes", "No"] },
    "agent",
  );
  const logs = await service.create(
    "ops",
    { type: "chore", title: "Move logs to the new bucket", body: "" },
    "andy",
  );
  await service.move("ops", logs.id, "done", "andy", { force: true });
  await service.ask("ops", logs.id, { text: "Delete the old bucket too?" }, "agent");
  const milestones = await seedEpic(service, tracker);
  const configChanges = new InMemoryConfigChangeStore();
  await seedSettingsChanges(configChanges);

  return createApp({
    projectAccess: ownerOnlyAccess(),
    verifier: {
      async verify(token) {
        if (token !== E2E_TOKEN) throw new Error("bad token");
        return { uid: "andy", email: "andy@example.com", emailVerified: true };
      },
    },
    allowedEmails: new Set(["andy@example.com"]),
    version: "e2e",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    // ADR-0097: no findings, so a project inbox shows the empty "Config proposals" row.
    configChanges,
    projectLogos,
    // AI-243: Settings → Models reads the default routing.
    routing: new InMemoryRoutingConfigStore(),
    // AI-249: empty, so the settings page's Spend caps panel shows $0.00 spent.
    spendLedger: new InMemorySpendLedger(),
    releaseNotes: await seedReleaseNotes(),
    // AI-311: OPS's epic is in a parked milestone, so its board group and panel say so.
    milestones,
    // AI-383: none stored, so OPS's epic panel offers Draft tickets (its milestone is parked).
    epicBreakdowns: new InMemoryEpicBreakdownStore(),
    taskEvals: new InMemoryTaskEvalStore(),
    // AI-1292: AI's ideas carry a stored review, so Board → Ideas shows recommendations.
    ideaReviews: await seedIdeaReview(tracker),
    // AI-1119: none stored, so Insights' Improve view shows its empty state.
    improveRuns: new InMemoryImproveRunStore(),
    // AI-584: OPS has a security run (open and dismissed risks) and a stale architecture run.
    systemReviews: await seedSystemReviews(),
    systemReviewSummaries: await seedSystemReviewSummaries(),
    // AI-366: Settings → GitHub, not connected yet, so it offers "Connect GitHub".
    github: {
      publicUrl: "http://127.0.0.1",
      connections: new InMemoryCodeHostConnectionStore(),
      events: new InMemoryCodeEventLog(),
      codeHostFor: () => new InMemoryCodeHost(),
      now: () => NOW,
    },
  });
}

/**
 * AI-1292: an ideas review of AI by Autopilot an hour ago: its first idea to Up next, its second
 * dropped, the rest kept, so the Ideas view shows each badge, the counts and the filter.
 */
async function seedIdeaReview(tracker: InMemoryWorkTracker) {
  const store = new InMemoryIdeaReviewStore();
  const ideas = (await tracker.listTickets("ai")).filter(
    (t) => t.stage === "backlog" && t.upNextRank === null && !t.archived && t.type !== "epic",
  );
  const move = (i: number) => (i === 0 ? "up_next" : i === 1 ? "drop" : "keep");
  const reason = {
    up_next: "Serves the current milestone.",
    drop: "Covered by another ticket.",
    keep: "Worth doing, not now.",
  };
  await store.put({
    projectId: "ai",
    at: minutesAgo(60),
    by: "autopilot",
    status: "done",
    failure: null,
    summary: "Most ideas can wait; one serves the current milestone and one is covered elsewhere.",
    recommendations: ideas.map((t, i) => ({
      ticketId: t.id,
      key: t.key,
      move: move(i),
      reason: reason[move(i)],
    })),
    ideaCount: ideas.length,
    leftOut: 0,
    fingerprint: "e2e",
    runId: null,
  });
  return store;
}

/**
 * AI-584: the Reviews page. OPS: a security run 3 days old (and one 10 days old, AI-592) (one open high risk, one dismissed
 * low) and a weekly architecture run 20 days old (stale, no findings); design and product never
 * ran. AI-770: an earlier milestone-end review of M2 (architecture with one open finding, product
 * clean) lists apart. AI: none, so the grid says "No recurring review yet".
 */
async function seedSystemReviews() {
  const store = new InMemorySystemReviewStore();
  const security: SystemReviewRun = {
    id: "security-ops-infra-12",
    projectId: "ops",
    type: "security",
    ranAt: minutesAgo(60 * 24 * 3),
    verdict: "concerns",
    summary: "System security review merged: 2 open risk(s) (0 critical, 1 high, 0 medium, 1 low).",
    source: {
      kind: "security_review_pr",
      repo: "albernhagen/ops-infra",
      number: 12,
      url: "https://github.com/albernhagen/ops-infra/pull/12",
      mergeSha: "b".repeat(40),
    },
    coverage: [],
    severityCounts: { critical: 0, high: 1, medium: 0, low: 1 },
    findings: [
      {
        id: "R-OPS-1",
        severity: "high",
        title: "Restore job can read every bucket",
        evidence: "",
        status: "open",
        ticketKey: null,
        reason: null,
      },
      {
        id: "R-OPS-2",
        severity: "low",
        title: "Backup logs keep object names",
        evidence: "",
        status: "dismissed",
        ticketKey: null,
        reason: "Names hold no secrets.",
      },
    ],
    findingsTotal: 2,
    sourceVersion: minutesAgo(60 * 24 * 3),
    recordedAt: minutesAgo(60 * 24 * 3),
  };
  const architecture: SystemReviewRun = {
    id: `weekly-${weekOf(minutesAgo(60 * 24 * 20))}-architecture`,
    projectId: "ops",
    type: "architecture",
    ranAt: minutesAgo(60 * 24 * 20),
    verdict: "pass",
    summary: "Covers milestone M2: Backups. Fits the brief: backups run from **one** scheduler.",
    source: { kind: "weekly_review", week: weekOf(minutesAgo(60 * 24 * 20)), runId: "w1" },
    coverage: [],
    severityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    findings: [],
    findingsTotal: 0,
    sourceVersion: minutesAgo(60 * 24 * 20),
    recordedAt: minutesAgo(60 * 24 * 20),
  };
  // AI-592: the review before, 10 days ago: the same high risk plus a medium one since fixed,
  // so security has a trend; architecture's one run says trends start after the second.
  const securityBefore: SystemReviewRun = {
    ...security,
    id: "security-ops-infra-11",
    ranAt: minutesAgo(60 * 24 * 10),
    verdict: "concerns",
    summary: "System security review merged: 2 open risk(s).",
    source: {
      ...security.source,
      number: 11,
      url: "https://github.com/albernhagen/ops-infra/pull/11",
    } as SystemReviewRun["source"],
    severityCounts: { critical: 0, high: 1, medium: 1, low: 0 },
    findings: [
      security.findings[0]!,
      {
        id: "R-OPS-3",
        severity: "medium",
        title: "Snapshots never expire",
        evidence: "",
        status: "open",
        ticketKey: null,
        reason: null,
      },
    ],
    sourceVersion: minutesAgo(60 * 24 * 10),
    recordedAt: minutesAgo(60 * 24 * 10),
  };
  await store.put(securityBefore);
  await store.put(security);
  await store.put(architecture);
  // AI-770: a milestone-end review recorded before they were folded into the weekly reviews.
  const m2Review = (type: "architecture" | "product"): SystemReviewRun => ({
    ...architecture,
    id: `milestone-m2-run1-${type}`,
    type,
    ranAt: minutesAgo(60 * 24 * 30),
    verdict: type === "architecture" ? "concerns" : "pass",
    summary:
      type === "architecture" ? "Two schedulers start restores." : "Backups meet M2's outcome.",
    source: {
      kind: "milestone_review",
      milestoneId: "m2",
      milestoneName: "M2: Backups",
      reviewRunId: "run1",
    },
    severityCounts: { critical: 0, high: 0, medium: type === "architecture" ? 1 : 0, low: 0 },
    findings:
      type === "architecture"
        ? [
            {
              id: "architecture-1",
              severity: "medium",
              title: "Two schedulers start restores",
              evidence: "`jobs/restore.ts` and `cron/restore.ts` both schedule it.",
              status: "open",
              ticketKey: null,
              reason: null,
            },
          ]
        : [],
    findingsTotal: type === "architecture" ? 1 : 0,
  });
  await store.put(m2Review("architecture"));
  await store.put(m2Review("product"));
  // AI-1508: the merged PR audit last read OPS 20 days ago; nothing merged since, so this week was
  // skipped and the type isn't stale.
  await store.put({
    ...architecture,
    id: `weekly-audit-${weekOf(minutesAgo(60 * 24 * 20))}`,
    type: "audit",
    summary: "Three merged PRs did what their tickets asked.",
    reviewedCommit: "c".repeat(40),
  });
  await store.put({
    ...architecture,
    id: `weekly-audit-${weekOf(minutesAgo(60))}`,
    type: "audit",
    ranAt: minutesAgo(60),
    verdict: "skipped",
    summary: "No changes this week: the default branch is still at commit ccccccc.",
    source: { kind: "weekly_review", week: weekOf(minutesAgo(60)), runId: null },
    sourceVersion: minutesAgo(60),
    recordedAt: minutesAgo(60),
  });
  return store;
}

/**
 * AI-593: OPS has this week's summary (watch, the open high risk first) and last week's; AI has
 * none, so its page says none is written yet.
 */
async function seedSystemReviewSummaries() {
  const store = new InMemorySystemReviewSummaryStore();
  const summary = (week: string, over: Partial<SystemReviewSummary>): SystemReviewSummary => ({
    projectId: "ops",
    week,
    status: "done",
    attempts: 1,
    startedAt: minutesAgo(60 * 24 * 2),
    writtenAt: minutesAgo(60 * 24 * 2),
    health: "watch",
    headline: "Backups are sound; one high security risk is still open.",
    overview: "Security found **one high** risk, open 10 days. Architecture is stale.",
    changed: ["Security: the snapshot expiry risk closed.", "No new findings this week."],
    risks: [
      {
        type: "security",
        runId: "security-ops-infra-12",
        findingId: "R-OPS-1",
        severity: "high",
        title: "Restore job can read every bucket",
        why: "Any restore can read customer data.",
        href: "/p/ops/reviews#finding-security-R-OPS-1",
      },
    ],
    nextTickets: [{ title: "Scope the restore job to its bucket", why: "Closes R-OPS-1." }],
    product: [],
    architecture: [],
    notes: null,
    cost: null,
    reviewRunIds: ["security-ops-infra-12"],
    runId: null,
    failure: null,
    ...over,
  });
  await store.update("ops", "2026-10-26", () =>
    summary("2026-10-26", {
      health: "poor",
      headline: "Two security risks open, one high.",
      changed: ["First summary."],
      writtenAt: minutesAgo(60 * 24 * 9),
    }),
  );
  // AI-1361: this week's summary says what the product and its architecture gained, and the cost.
  const pr = (n: number, key: string) => ({
    prNumber: n,
    href: `https://github.com/acme/ops/pull/${n}`,
    ticketKey: key,
  });
  await store.update("ops", "2026-11-02", () =>
    summary("2026-11-02", {
      product: [
        {
          text: "You can restore one table from last night's backup without restoring the whole database.",
          links: [pr(41, "OPS-12"), pr(43, "OPS-14")],
        },
      ],
      architecture: [
        {
          text: "Backups moved from a nightly cron on the VM to a scheduled job, so they no longer stop when the VM restarts.",
          links: [pr(42, "OPS-13")],
        },
      ],
      notes: { read: 6, total: 6, complete: true },
      cost: { weekMicroUsd: 420_000, month: "2026-11", monthMicroUsd: 420_000 },
    }),
  );
  return store;
}

/**
 * M4.12: AI's settings Changes list: a flip of auto-refine, reverted, and the revert itself.
 * Values match the project's current settings, so the settings page reads consistently.
 */
async function seedSettingsChanges(store: InMemoryConfigChangeStore) {
  const change = (id: string, minutes: number, from: boolean, reason: string) =>
    store.append(
      ConfigChange.parse({
        id,
        entity: "project",
        entityId: "ai",
        projectId: "ai",
        diff: { autoRefine: { from, to: !from } },
        actor: "andy",
        reason,
        status: "applied",
        createdAt: minutesAgo(minutes),
        appliedAt: minutesAgo(minutes),
      }),
    );
  await change("change-flip", 30, true, "");
  await store.markReverted("change-flip", "user:andy", minutesAgo(10));
  await change("change-revert", 10, false, "Revert of change-flip");
}

const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString();
const route = { harness: "claude-code", provider: "claude-sub", model: "sonnet" } as const;

/**
 * AI-28: Board v2: tickets that put every card marker on the board: no type, a run in flight
 * (refine and build), a PR in each state, a blocked Ready card ranked above the next one, and
 * two Done tickets for the strip (no Monitoring stage until M6, ADR-0069). Nothing here flags a ticket or asks a question, so the
 * inbox and ticket page screenshots don't change.
 */
async function seedBoardMarkers(
  service: TicketService,
  tracker: InMemoryWorkTracker,
  runs: InMemoryRunStore,
  {
    panel,
    palette,
    model,
  }: { panel: string; palette: string; model: { id: string; rank: string } },
) {
  const startRun = async (ticketId: string, step: "refine" | "build", minutes: number) => {
    const run = await runs.create({ projectId: "ai", ticketId, step, route, tier: null });
    // A fixed branch: the real one ends in the run's random id, which would change the screenshots.
    const branch = step === "build" ? "agent/AI-7/seeded-run" : null;
    await runs.update(run.id, { status: "running", startedAt: minutesAgo(minutes), branch }, [
      "queued",
    ]);
  };
  const at = async (stage: Stage, fields: NewTicket) => {
    const t = await service.create("ai", fields, "andy");
    await service.move("ai", t.id, stage, "andy", { force: true });
    return t;
  };
  const pr = (ticketId: string, number: number, state: "open" | "merged" | "closed") =>
    tracker.linkPullRequest(
      "ai",
      ticketId,
      { number, url: `https://github.com/albernhagen/andy-intelligence/pull/${number}`, state },
      "system",
    );

  await startRun(panel, "refine", 1);

  const epics = await at("ready", {
    ...ready,
    type: "feature",
    title: "Epic grouping on the board",
    blockedBy: [palette],
  });
  // Blocked and first in the queue, so "Next" goes to the ticket below it.
  await service.update("ai", epics.id, { rank: rankBetween(null, model.rank) }, "andy");

  const cost = await at("in_progress", { ...ready, type: "feature", title: "Run cost on cards" });
  await startRun(cost.id, "build", 12);

  const scroll = await at("ready_for_review", {
    ...ready,
    type: "bug",
    title: "Inbox loses its scroll position",
  });
  await pr(scroll.id, 61, "closed");
  await pr(scroll.id, 62, "open");

  const auto = await at("done", {
    ...ready,
    type: "chore",
    title: "Refine starts on its own",
  });
  await pr(auto.id, 58, "merged");
  const core = await at("done", { ...ready, type: "feature", title: "Ticket core" });
  await pr(core.id, 40, "merged");

  await service.create("ai", { title: "Keyboard shortcuts" }, "andy");
}

/**
 * AI-86: Board: group by epic: an OPS epic with children in three lanes, one Done, for the
 * grouped-board screenshot. OPS, not AI, so the AI board and story panel screenshots don't
 * change; nothing here asks a question, so the inbox doesn't either. AI-311: the epic is in a
 * parked milestone, so the grouped board and the epic panel show "M2: Backups · Parked".
 */
async function seedEpic(service: TicketService, tracker: InMemoryWorkTracker) {
  const milestones = new InMemoryMilestoneStore();
  await milestones.create({
    id: "m2",
    projectId: "ops",
    name: "M2: Backups",
    outcome: "Every backup restores, and a failed one alerts",
    order: 2,
    status: "parked",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  });
  const epic = await service.create(
    "ops",
    { type: "epic", title: "Backups you can trust", body: "" },
    "andy",
  );
  await tracker.updateTicket("ops", epic.id, { fields: { milestoneId: "m2" } }, "andy");
  const child = async (stage: Stage, fields: NewTicket) => {
    const t = await service.create("ops", { ...ready, ...fields, parentId: epic.id }, "andy");
    await service.move("ops", t.id, stage, "andy", { force: true });
  };
  await child("ready", { type: "chore", title: "Monthly restore drill" });
  await child("in_progress", { type: "feature", title: "Alert when a backup fails" });
  await child("done", { type: "chore", title: "Backups to a second region" });
  // AI-400: Ideas grouped by milestone, then epic: an approved milestone's epic with two ideas,
  // a parked milestone's epic with one idea (its group starts collapsed), and one with no epic.
  await milestones.create({
    id: "m1",
    projectId: "ops",
    name: "M1: Restore drills",
    outcome: "Every service has a timed, rehearsed restore",
    order: 1,
    status: "approved",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  });
  const drills = await service.create(
    "ops",
    { type: "epic", title: "Rehearsed restores", body: "" },
    "andy",
  );
  await tracker.updateTicket("ops", drills.id, { fields: { milestoneId: "m1" } }, "andy");
  for (const title of ["Restore runbook per service", "Time each restore"])
    await service.create("ops", { type: "chore", title, parentId: drills.id }, "andy");
  const archive = await service.create(
    "ops",
    { type: "epic", title: "Archive old backups", body: "" },
    "andy",
  );
  await tracker.updateTicket("ops", archive.id, { fields: { milestoneId: "m2" } }, "andy");
  await service.create(
    "ops",
    { type: "chore", title: "Restore test from the archive", parentId: archive.id },
    "andy",
  );
  await service.create("ops", { type: "chore", title: "Rotate backup keys" }, "andy");
  return milestones;
}

/**
 * AI-159: What's new for OPS (its epic is seeded above): a note with every field, a backfilled
 * one and one with no note, over two days. OPS only, so no AI screenshot changes.
 */
async function seedReleaseNotes() {
  const notes = new InMemoryReleaseNoteStore();
  const repo = "https://github.com/albernhagen/ops";
  const note = (
    number: number,
    title: string,
    body: string,
    ticket: { key: string; title: string } | null,
    minutes: number,
    fallback?: string,
  ) =>
    notes.put(
      buildReleaseNote({
        projectId: "ops",
        pr: { number, url: `${repo}/pull/${number}`, title },
        details: { body, mergedBy: "albernhagen", mergedAt: minutesAgo(minutes) },
        ticket: ticket ? { ...ticket, risk: "low" } : null,
        files: [
          { path: "docs/features/backup-alerts.md" },
          { path: "docs/runbooks/restore-drill.md" },
        ],
        recordedAt: minutesAgo(minutes),
        ...(fallback ? { fallback: { source: "backfill" as const, whatChanged: fallback } } : {}),
      }),
    );
  await note(
    12,
    "OPS-8: Backups to a second region",
    [
      "What changed: Backups now land in a second region, so one outage can't lose them.",
      "How it works: A nightly job copies each snapshot to the second bucket and checks its hash.",
      "Needs you: Approve the bucket's cost in the project settings.",
    ].join("\n"),
    { key: "OPS-8", title: "Backups to a second region" },
    30,
  );
  await note(11, "Chore(deps): Bump the test runner", "", null, 90);
  await note(
    9,
    "OPS-7: Alert when a backup fails",
    "Adds the alert.",
    { key: "OPS-7", title: "Alert when a backup fails" },
    60 * 26,
    "A failed backup now pages the on-call channel.",
  );
  return notes;
}
