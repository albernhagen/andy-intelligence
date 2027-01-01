import { useEffect, useRef, useState } from "react";
import { useParams, useSearch } from "@tanstack/react-router";
import { DoAllSection, type ChatAnchorRef, type DoAllCluster } from "@andy/contracts";
import {
  adviceLine,
  needsYouAdvice,
  inboxDecisions,
  isReadyMerge,
  requiredOpenOf,
  TAKE_RECOMMENDED_INBOX_LABEL,
  TAKE_RECOMMENDED_LABEL,
  type WhyYouItem,
} from "@andy/domain";
import { ChatAboutThis } from "@/components/chat-opener";
import { ConfigChanges } from "@/components/ConfigChanges";
import { SectionProposalsWaiting } from "@/components/inbox/SectionProposals";
import { useWaitingBreakdowns } from "@/components/EpicBreakdown";
import {
  AlertGroupDetail,
  bumpLine,
  AlertProblemDetail,
} from "@/components/inbox/DependencyAlerts";
import { InboxAllClear } from "@/components/inbox/AllClear";
import { BlockerDetail } from "@/components/inbox/CriticalBlockers";
import { DoAllDialog, MergeAllButton } from "@/components/inbox/DoAllDialog";
import { HandChecks } from "@/components/inbox/HandChecks";
import { OpenAtTop } from "@/components/inbox/OpenAtTop";
import { InboxBreakdown } from "@/components/inbox/InboxBreakdown";
import { groupSectionId, InboxDecisions } from "@/components/inbox/InboxDecisions";
import { PlanChangesWaiting } from "@/pages/PlanChangePage";
import { useWaitingPlanChanges } from "@/lib/plan-change-queries";
import { InboxTicketCard } from "@/components/inbox/InboxTicketCard";
import { WhyYou } from "@/components/inbox/WhyYou";
import { ReviewAlertDetail } from "@/components/inbox/ReviewAlerts";
import { NowStrip } from "@/components/inbox/NowStrip";
import { MergeDetail, mergeWhy, updatingText } from "@/components/inbox/MergesWaiting";
import { AutoPlanHolds, EpicsToBreakDown, useAutoPlanHolds } from "@/components/setup/FirstStories";
import { useAutoPlanOnMount } from "@/lib/auto-plan";
import { Loading, QueryError } from "@/components/Status";
import { Button } from "@/components/ui/button";
import { useWaitingCounts } from "@/components/useWaitingCounts";
import { countIn, groupCountIn, inboxCards, NEEDS_YOU_GROUPS } from "@/lib/needs-you";
import { useNeedsYou, useProjects } from "@/lib/queries";
import { showsError } from "@/lib/live";
import { useIsPhone } from "@/lib/use-phone";
import { cn } from "@/lib/utils";
import {
  entryKey,
  entryTitle,
  inboxEntries,
  type Entry,
  type Group,
  pickedIndex,
} from "@/components/inbox/inbox-entry";

/** The detail pane's id: list rows point `1`–`9`, `a` and Enter at it (shortcuts.ts). */
const DETAIL_ID = "inbox-detail";

/**
 * Needs-you inbox, the home screen (ARCHITECTURE §7.5; AI-371: list beside detail). The list:
 * PRs waiting for Andy's merge (To merge, outside the Needs-you count: AI-872), then one row per
 * ticket with its open questions, most unblocking first (order and counts from
 * `lib/needs-you.ts`), Done, Cancelled and archived tickets last under "Finished, questions left"; under `/all/inbox` grouped by project. The picked row's decisions show beside
 * it. On a phone, one decision at a time with its place in the queue.
 *
 * A queue (AI-544): the first row is picked on open, the detail says its place ("2 of 7"), and
 * settling it picks (and focuses) the row now in its place, so j / k / Enter carry on. The last
 * one settled leaves an all-clear that lists what runs on its own.
 */
export function InboxPage() {
  const { projectId }: { projectId?: string } = useParams({ strict: false });
  const needsYou = useNeedsYou();
  const projects = useProjects();
  const breakdowns = useWaitingBreakdowns(projectId);
  const counts = useWaitingCounts();
  // An epic with a drafted breakdown waiting is listed there, not under "to break down".
  const draftedKeys = breakdowns.shown.map((w) => w.epicKey);
  const holds = useAutoPlanHolds(projectId);
  // AI-1331: plan changes are decisions too (the list's block reads the same query).
  const planChanges = useWaitingPlanChanges(projectId);
  // AI-546: opening the inbox runs auto-plan for its projects (drafts due since the last pass).
  useAutoPlanOnMount(projectId);
  const phone = useIsPhone();
  // The picked row, and where it was: when it leaves (answered), the row now there is picked.
  // A link from a board card (AI-549) opens its row: `?item=<row id>`, e.g. a merge's PR URL.
  const { item }: { item?: string } = useSearch({ strict: false });
  const [picked, setPicked] = useState<{ id: string; index: number; steps?: string[] } | null>(
    item ? { id: item, index: 0 } : null,
  );
  // AI-925: the routine group whose Do all dialog is open (AI-1051: Take recommended).
  const [doAll, setDoAll] = useState<DoAllCluster | null>(null);
  // AI-1222: the inbox section whose Take recommended actions dialog is open.
  const [sectionRun, setSectionRun] = useState<DoAllSection | null>(null);
  // AI-1223: the whole inbox's Take recommended actions dialog is open.
  const [inboxRun, setInboxRun] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  if (needsYou.isPending) return <Loading />;
  if (needsYou.data === undefined || showsError(needsYou))
    return (
      <QueryError
        error={needsYou.error}
        what="the Needs-you inbox"
        onRetry={() => void needsYou.refetch()}
      />
    );

  const cards = inboxCards(needsYou.data, projectId);
  const { waitingMerges } = needsYou.data;
  const merges = waitingMerges.merges.filter((m) => !projectId || m.projectId === projectId);
  const { dependencyAlerts } = needsYou.data;
  const alerts = dependencyAlerts.alerts.filter((a) => !projectId || a.projectId === projectId);
  const alertGroups = dependencyAlerts.groups.filter(
    (g) => !projectId || g.projectId === projectId,
  );
  const problems = dependencyAlerts.problems.filter((p) => !projectId || p.projectId === projectId);
  const reviews = needsYou.data.systemReviewAlerts.filter(
    (r) => !projectId || r.projectId === projectId,
  );
  const sectionProposals = needsYou.data.sectionProposals.filter(
    (r) => !projectId || r.projectId === projectId,
  );
  // AI-901: a global blocker (quota) shows in every project's inbox too.
  const blockers = needsYou.data.criticalBlockers.filter(
    (b) => !projectId || b.projectId === null || b.projectId === projectId,
  );
  const entries = inboxEntries({
    blockers,
    merges,
    breakdowns: breakdowns.shown,
    security: { alerts, groups: alertGroups, problems },
    reviews,
    cards,
    projects: projects.data ?? [],
  });
  // Every row with an action, as the header, side nav and What's next count them (AI-539); the
  // auto-plan cap notice is no row of its own (its epics are listed under "to break down").
  const count = counts ? countIn(counts, projectId) : 0;
  // AI-1051: the ranked decisions above the list, built by the domain's row builder (AI-1155)
  // with this page's own labels and titles; routine clusters the list doesn't show row by row
  // (config proposals, epics to break down) come from the counts.
  const decisions = inboxDecisions({
    inbox: needsYou.data,
    projectId,
    blockers,
    merges,
    breakdowns: breakdowns.shown,
    alertGroups,
    alertProblems: problems,
    reviews,
    planChanges: planChanges.shown,
    sectionProposals,
    waitingBehind: needsYou.data.waitingBehind,
    ...(counts ? { counts } : {}),
    labels: new Map(entries.map((e) => [e.id, { label: entryKey(e), title: entryTitle(e) }])),
  });
  const summary = (
    <>
      <InboxDecisions
        decisions={decisions}
        linked={!phone}
        onApply={setDoAll}
        onPick={(id) => {
          const i = entries.findIndex((e) => e.id === id);
          if (i !== -1) pick(i);
        }}
      />
      {doAll && (
        <DoAllDialog cluster={doAll} projectId={projectId ?? null} onClose={() => setDoAll(null)} />
      )}
      {sectionRun && (
        <DoAllDialog
          section={sectionRun}
          projectId={projectId ?? null}
          onClose={() => setSectionRun(null)}
        />
      )}
      {inboxRun && (
        <DoAllDialog inbox projectId={projectId ?? null} onClose={() => setInboxRun(false)} />
      )}
    </>
  );
  // AI-535: waiting breakdowns are list rows, so a failed read says so instead of hiding them.
  const breakdownsFailed = breakdowns.error ? (
    <QueryError
      error={breakdowns.error}
      what="the waiting epic breakdowns"
      onRetry={() => void breakdowns.refetch()}
    />
  ) : null;
  // AI-872: PRs to merge are outside the count, so the inbox isn't empty while one is listed.
  const nothing =
    count === 0 && merges.length === 0 && holds.shown.length === 0 && !breakdownsFailed;
  const found = pickedIndex(entries, picked);
  // The pick moved with its row: save where it is now, so settling it picks the row after it. Its
  // `steps` stay: a second hand check pressed before the first one left still has to be followed.
  const row = entries[found];
  if (picked && row && (found !== picked.index || row.id !== picked.id))
    setPicked({ ...picked, id: row.id, index: found });
  const index = found !== -1 ? found : Math.min(picked?.index ?? 0, entries.length - 1);
  const current = entries[index];
  const pick = (i: number) => setPicked({ id: entries[i]!.id, index: i });
  // AI-1511: trying a hand check keeps its row's steps, so the pick follows them (`pickedIndex`).
  const onTry = () => {
    if (current?.kind !== "ticket" || !current.card.handChecks) return;
    const steps = current.card.handChecks.tickets.map((t) => t.id);
    setPicked({ id: current.id, index, steps });
  };

  // AI-683: one section per kind of ask, quick asks first; its number is the count's part.
  const sections = [
    ...NEEDS_YOU_GROUPS.map((g) => ({
      group: g.id,
      title: g.title,
      note: g.note,
      rows: entries.filter((e) => e.group === g.id),
      n: counts ? groupCountIn(counts, g.id, projectId) : 0,
    })),
    {
      group: "stale" as Group,
      title: "Finished, questions left",
      note: "Done, cancelled or archived tickets still holding questions. Answer each question to clear it.",
      rows: entries.filter((e) => e.group === "stale"),
      n: entries.filter((e) => e.group === "stale").length,
    },
    // AI-1578: a PR being updated from main is listed, but its heading doesn't count it.
  ].map((s) => {
    const n = Math.max(s.n, s.rows.filter(waitsForAndy).length);
    return { ...s, n, shown: n > 0 || s.rows.length > 0 };
  });
  // Plan changes, epics to break down and config proposals are decisions:
  // listed under "Answer and approve" with the breakdown and question rows.
  const decideBlocks = (
    <>
      <PlanChangesWaiting projectId={projectId} />
      <AutoPlanHolds projectId={projectId} />
      <EpicsToBreakDown projectId={projectId} skipKeys={draftedKeys} />
      <ConfigChanges projectId={projectId} />
      <SectionProposalsWaiting rows={sectionProposals} showProject={!projectId} />
    </>
  );

  const heading = (
    <div>
      <h2 className="heading-section">
        Needs you <span className="text-muted-foreground tabular-nums">{count}</span>
      </h2>
      {/* AI-1223: every section's Take recommended actions in one list and one run. */}
      {!nothing && (
        <Button size="sm" variant="outline" className="mt-2" onClick={() => setInboxRun(true)}>
          {TAKE_RECOMMENDED_INBOX_LABEL}
        </Button>
      )}
    </div>
  );

  if (phone)
    return (
      <section className="space-y-4">
        <NowStrip projectId={projectId} />
        {heading}
        {summary}
        {breakdownsFailed}
        {nothing && <p className="text-muted-foreground">Nothing needs you.</p>}
        {nothing && <InboxAllClear projectId={projectId} />}
        {/* AI-683: the queue runs in group order, merges first; the decisions with their own
            cards follow it. */}
        <MergeAllButton merges={merges} projectId={projectId} />
        {current && (
          <PhoneDecision
            entry={current}
            index={index}
            count={entries.length}
            onMove={(delta) => pick(index + delta)}
            onTry={onTry}
          />
        )}
        {decideBlocks}
      </section>
    );

  // AI-545: the Now strip sits above the list and detail: what runs, what's stuck, what shipped.
  return (
    <div className="space-y-3">
      <NowStrip projectId={projectId} />
      {summary}
      {/* overflow-clip, not hidden: hidden makes the section a scroll box, so the detail's
          sticky would stick to it instead of to the window. */}
      <section className="grid min-h-[calc(100dvh-2rem)] grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)] overflow-clip rounded-lg border border-border">
        <div className="space-y-4 border-r border-border p-3">
          {heading}
          {breakdownsFailed}
          {nothing && <p className="text-muted-foreground">Nothing needs you.</p>}
          {sections.map(({ group, title, note, n, rows, shown }) =>
            // "Answer and approve" always renders: its plan and proposal blocks keep
            // their own state, so they never remount when its count reaches 0. With nothing
            // counted it has no heading and no name.
            !shown && group !== "decide" ? null : (
              <section
                key={group}
                id={groupSectionId(group)}
                aria-label={shown ? title : undefined}
                className="space-y-1"
              >
                {shown && (
                  <div className="flex items-baseline justify-between gap-2 px-2">
                    <h3 className="heading-group">
                      {title} <span className="tabular-nums">{n}</span>
                    </h3>
                    {/* AI-1222: one button per section runs every group's Do all under it,
                        replacing the section's own Merge all. */}
                    {n > 0 && DoAllSection.safeParse(group).success && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="whitespace-nowrap"
                        aria-label={`${TAKE_RECOMMENDED_LABEL}: ${title}`}
                        onClick={() => setSectionRun(DoAllSection.parse(group))}
                      >
                        {TAKE_RECOMMENDED_LABEL}
                      </Button>
                    )}
                  </div>
                )}
                {shown && note && <p className="px-2 text-xs text-muted-foreground">{note}</p>}
                {group === "decide" && decideBlocks}
                {rows.length > 0 && (
                  <ul className="space-y-0.5">
                    {rows.map((e) => {
                      const i = entries.indexOf(e);
                      return (
                        <li key={e.id}>
                          <Row entry={e} picked={i === index} onPick={() => pick(i)} />
                        </li>
                      );
                    })}
                  </ul>
                )}
                {group === "merge" && waitingMerges.truncated && (
                  <p className="px-2 text-xs text-muted-foreground">
                    More tickets are in review than one read checks: some PRs may be missing.
                  </p>
                )}
                {group === "security" && dependencyAlerts.truncated && (
                  <p className="px-2 text-xs text-muted-foreground">
                    More repos or alerts than one read checks: some alerts may be missing.
                  </p>
                )}
              </section>
            ),
          )}
        </div>
        {/* AI-1045: the detail stays in view however far the list is scrolled, and opens at its
            top on every pick. */}
        <div className="bg-raised">
          <div
            id={DETAIL_ID}
            ref={detailRef}
            data-nav-detail-root
            data-testid="inbox-detail-pane"
            className="sticky top-0 max-h-dvh space-y-3 overflow-y-auto px-6 py-4"
          >
            {current ? (
              <>
                <OpenAtTop key={current.id} pane={detailRef} />
                <QueuePlace index={index} count={entries.length} />
                {/* Keyed: the next item never inherits the settled one's typed answer. */}
                <Detail key={current.id} entry={current} onTry={onTry} />
              </>
            ) : nothing ? (
              <InboxAllClear projectId={projectId} />
            ) : (
              <p className="text-muted-foreground">
                The items on the left open their own page: j / k to move, Enter to open.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

/** What a row says under its title: the one question, or how many and what kind. */
/** False for a PR being updated from main (AI-1578): a row with nothing for Andy to do yet. */
const waitsForAndy = (e: Entry) => e.kind !== "merge" || isReadyMerge(e.merge);

function summary(entry: Entry): string {
  if (entry.kind === "blocker") return entry.blocker.detail ?? entry.blocker.why;
  if (entry.kind === "merge")
    return `PR #${entry.merge.prNumber} · ${updatingText(entry.merge) ?? mergeWhy(entry.merge)}`;
  if (entry.kind === "alert") {
    const g = entry.alerts;
    const bump = bumpLine(g);
    const image = g.source === "image-scan" ? "main's image scan" : null;
    return [g.repo, image, g.fixVersion ? `Bump to ${g.fixVersion}` : "No fix yet", bump]
      .filter(Boolean)
      .join(" · ");
  }
  if (entry.kind === "alert-problem") return entry.problem.nextStep;
  if (entry.kind === "review") return `${entry.review.projectKey} · ${entry.review.nextStep}`;
  if (entry.kind === "breakdown") {
    const n = entry.waiting.breakdown.proposal.tickets.length;
    const open = entry.card?.questions.length ?? 0;
    // AI-638: proposed split epics wait on the same approval.
    const split = entry.waiting.breakdown.proposal.split?.length ?? 0;
    return [
      `${n} ${n === 1 ? "ticket" : "tickets"} drafted`,
      split > 0 && `${split} more ${split === 1 ? "epic" : "epics"} proposed`,
      open > 0 && `${open} ${open === 1 ? "question" : "questions"}`,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  if (entry.card.handChecks) return entry.card.handChecks.line;
  const { questions } = entry.card;
  if (questions.length === 0) {
    // AI-444: a failed task's own reason, the same line the ticket page leads with.
    const advice = entry.card.ticket ? needsYouAdvice(entry.card.ticket) : null;
    return advice ? adviceLine(advice) : "Flagged for you";
  }
  if (questions.length === 1) return questions[0]!.text;
  const urgent = questions.filter((q) => q.urgency === "high").length;
  const suggested = questions.filter((q) => q.suggestedAnswer).length;
  return [
    `${questions.length} questions`,
    urgent > 0 && `${urgent} urgent`,
    suggested > 0 && `${suggested} with a suggestion`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Where the picked item sits in the queue, with a bar: "2 of 7" (AI-544). */
function QueuePlace({ index, count }: { index: number; count: number }) {
  return (
    <div className="flex items-center gap-3">
      <p className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {index + 1} of {count} <span>in this list</span>
      </p>
      <div
        role="progressbar"
        aria-label="Place in the inbox"
        aria-valuemin={1}
        aria-valuemax={count}
        aria-valuenow={index + 1}
        className="h-1 max-w-48 flex-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full rounded-full bg-primary"
          style={{ width: `${((index + 1) / count) * 100}%` }}
        />
      </div>
    </div>
  );
}

/**
 * A list row: a stop for `j` / `k` (AI-338), picked when it takes focus, so the keys walk the
 * list and its decisions show beside it. Its `1`–`9`, `a` and Enter act on the detail. When it
 * becomes the pick because the row before it was settled (focus fell to the page), it takes
 * focus, so the keys go on from here (AI-544); never on first render, so opening steals nothing.
 */
function Row({ entry, picked, onPick }: { entry: Entry; picked: boolean; onPick: () => void }) {
  const key = entryKey(entry);
  const ref = useRef<HTMLButtonElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const active = document.activeElement;
    if (picked && (active === null || active === document.body))
      ref.current?.focus({ preventScroll: true });
  }, [picked]);
  return (
    <button
      ref={ref}
      type="button"
      aria-label={`${key}: ${entryTitle(entry)}`}
      aria-current={picked ? "true" : undefined}
      data-nav-item
      data-nav-detail={DETAIL_ID}
      onFocus={onPick}
      onClick={onPick}
      className={cn(
        "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2 rounded-md border-l-2 border-transparent px-2 py-1.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring",
        picked && "border-selected-edge bg-selected hover:bg-selected",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 -translate-y-0.5 rounded-full",
          entry.group === "critical" ? "bg-destructive" : "bg-attention",
        )}
      />
      <span className="truncate">{entryTitle(entry)}</span>
      <span className="font-mono text-xs text-muted-foreground tabular-nums">{key}</span>
      <span className="col-start-2 col-end-4 truncate text-xs text-muted-foreground">
        {summary(entry)}
      </span>
    </button>
  );
}

/** The row's project and what its "Why you" reads (AI-721). */
function whyItem(entry: Entry): { projectId: string; item: WhyYouItem | null } {
  switch (entry.kind) {
    case "blocker":
      // Autopilot never settles a halting blocker: the section says so, no line per row.
      return { projectId: entry.blocker.projectId ?? "", item: null };
    case "merge":
      return {
        projectId: entry.merge.projectId,
        item: { type: "merge", reasons: entry.merge.reasons, ticketTitle: entry.merge.ticketTitle },
      };
    case "breakdown": {
      const open = new Set((entry.card?.questions ?? []).map((q) => q.id));
      const { breakdown } = entry.waiting;
      return {
        projectId: entry.waiting.projectId,
        item: { type: "breakdown", breakdown, requiredOpen: requiredOpenOf(breakdown, open) },
      };
    }
    case "alert":
      return { projectId: entry.alerts.projectId, item: { type: "security" } };
    case "alert-problem":
      return { projectId: entry.problem.projectId, item: { type: "security" } };
    case "review":
      return { projectId: entry.review.projectId, item: { type: "security" } };
    case "ticket": {
      const { ticket, questions: qs } = entry.card;
      return {
        projectId: entry.card.projectId,
        item: ticket ? { type: "ticket", ticket, openQuestions: qs.length, questions: qs } : null,
      };
    }
  }
}

/**
 * What the row's "Chat about this" opens on (AI-647): its ticket or epic, else its project; null
 * for a blocker with no project.
 */
function chatAnchorOfEntry(entry: Entry): { projectId: string; anchor: ChatAnchorRef } | null {
  switch (entry.kind) {
    case "ticket":
      // AI-1511: a hand checks row is about several tickets, so its chat is the project's.
      return entry.card.ticket && !entry.card.handChecks
        ? { projectId: entry.card.projectId, anchor: `ticket:${entry.card.ticket.key}` }
        : { projectId: entry.card.projectId, anchor: "project" };
    case "breakdown":
      return { projectId: entry.waiting.projectId, anchor: `ticket:${entry.waiting.epicKey}` };
    case "merge":
      return { projectId: entry.merge.projectId, anchor: `ticket:${entry.merge.ticketKey}` };
    default: {
      const { projectId } = whyItem(entry);
      return projectId ? { projectId, anchor: "project" } : null;
    }
  }
}

/**
 * The picked row's detail, led by its "Why you" line while Autopilot is on (AI-721), and "Chat
 * about this" on its item (AI-647).
 */
function Detail({ entry, only, onTry }: { entry: Entry; only?: boolean; onTry: () => void }) {
  const { projectId, item } = whyItem(entry);
  const chat = chatAnchorOfEntry(entry);
  return (
    <div className="space-y-3">
      <WhyYou projectId={projectId} item={item} />
      <DetailBody entry={entry} only={only} onTry={onTry} />
      {chat && <ChatAboutThis projectId={chat.projectId} anchor={chat.anchor} />}
    </div>
  );
}

function DetailBody(props: { entry: Entry; only?: boolean | undefined; onTry: () => void }) {
  const { entry, only, onTry } = props;
  if (entry.kind === "blocker") return <BlockerDetail blocker={entry.blocker} />;
  if (entry.kind === "merge") return <MergeDetail merge={entry.merge} />;
  if (entry.kind === "alert") return <AlertGroupDetail group={entry.alerts} alerts={entry.list} />;
  if (entry.kind === "alert-problem") return <AlertProblemDetail problem={entry.problem} />;
  if (entry.kind === "review") return <ReviewAlertDetail alert={entry.review} />;
  if (entry.kind === "breakdown")
    return (
      <InboxBreakdown waiting={entry.waiting} card={entry.card} projectName={entry.projectName} />
    );
  if (entry.card.handChecks)
    return (
      <HandChecks
        handChecks={entry.card.handChecks}
        projectName={entry.projectName}
        onTry={onTry}
      />
    );
  return (
    <InboxTicketCard
      card={entry.card}
      projectName={entry.projectName}
      projectNames={entry.projectNames}
      only={only}
    />
  );
}

/** The phone's one decision (AI-371): its place in the queue, then the first question. */
function PhoneDecision(props: {
  entry: Entry;
  index: number;
  count: number;
  onMove: (delta: 1 | -1) => void;
  onTry: () => void;
}) {
  const { entry, index, count, onMove, onTry } = props;
  const questions = entry.kind === "ticket" ? entry.card.questions.length : 0;
  return (
    <div className="space-y-3 rounded-lg border border-border bg-raised p-3">
      <div className="space-y-1">
        <div aria-hidden className="flex gap-1">
          {Array.from({ length: count }, (_, i) => (
            <span
              key={i}
              className={cn("h-1 flex-1 rounded-full", i <= index ? "bg-primary" : "bg-muted")}
            />
          ))}
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {index + 1} of {count}
          {questions > 1 && ` · question 1 of ${questions}`} <span>in this list</span>
        </p>
      </div>
      <Detail key={entry.id} entry={entry} only onTry={onTry} />
      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          className="h-11 flex-1"
          disabled={index === 0}
          onClick={() => onMove(-1)}
        >
          Previous
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11 flex-1"
          disabled={index === count - 1}
          onClick={() => onMove(1)}
        >
          Next
        </Button>
      </div>
    </div>
  );
}
