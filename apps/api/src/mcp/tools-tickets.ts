import {
  changeRecordId,
  NewQuestion,
  TicketFields,
  TicketKey,
  Timestamp,
  type Project,
  type PrWait,
  type Ticket,
  type TicketEvent,
  type Worker,
  type Run as AgentTask,
  type EpicBreakdown,
  type WhyYou,
} from "@andy/contracts";
import {
  DomainError,
  NO_STORED_COSTS,
  inboxCards,
  breakdownQuestionTickets,
  epicStateOf,
  readEpicRollup,
  statusLineTickets,
  milestoneOrderOf,
  ticketMilestoneHold,
  ticketStatusLine,
  linkedPullRequest,
  adviceNeedsPr,
  needsYouAdvice,
  needsYouAction,
  needsYouLinks,
  subjectWorkflow,
  latestPullRequestLink,
  type InboxCard,
  type NeedsYouDecisions,
  type TicketStatus,
  requiredOpenOf,
  whyContext,
  toleranceOf,
  whyYou,
  type WhyContext,
  type WhyYouItem,
  isRefining,
  shownStageFields,
  isPlatformFix,
} from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { countsView, decisionsOf, readWaiting, rolloutView } from "../waiting-counts";
import { childrenWithWaits } from "./epic-waits";
import { CHAT_ACTION_META, run, summary, type ToolDeps } from "./tools";

/**
 * Parity tools (AI-40): each decision the UI offers on a ticket has a tool here. Rules live in
 * TicketService, shared with the REST API. Also the inbox view both harnesses and `status` read.
 */

/** Cards that get a status line and plan: each costs a few reads (ADR-0028). Past it: null. */
export const MAX_INBOX_CARD_DETAILS = 50;

const Key = TicketKey.describe('Ticket key, e.g. "AI-42".');

const EditInput = {
  ticket: Key,
  ...TicketFields.pick({
    type: true,
    title: true,
    body: true,
    acceptanceCriteria: true,
    assumptions: true,
    size: true,
    sizeReason: true,
    outOfScope: true,
    touches: true,
    overrides: true,
    // AI-291: the PATCH route's flag and scores, with the same schemas.
    needsAttention: true,
    risk: true,
    riskReason: true,
    confidence: true,
    confidenceReason: true,
    productImpact: true,
    productImpactReason: true,
    architectureImpact: true,
    architectureImpactReason: true,
  }).shape,
  outcome: TicketFields.shape.outcome.describe(
    "Epics only: what is true when the epic is done, at most 300 characters; null clears it.",
  ),
  needsCheck: TicketFields.shape.needsCheck.describe(
    "Epics only (ADR-0164): true makes the epic wait for Andy's check when its last ticket is Done, instead of closing itself; he closes it with move_ticket to done.",
  ),
  urgent: TicketFields.shape.urgent.describe(
    "Owner only: true marks the ticket Urgent, so in its project the next free agent task slot goes to its refine, build or fix before any ticket that isn't urgent (blockers, file overlaps, caps and quota still apply; running tasks are never stopped). false clears it.",
  ),
  postDeployCriteria: TicketFields.shape.postDeployCriteria.describe(
    "ADR-0270: the acceptance criteria, copied word for word, a post-deploy check can see on the live app without signing in; the ticket page's Checked after deploy. Replaces the list; [] means none can (the ticket gets only the deploy's health check, then Done as deployed, not verified). Marks that match no criterion are ignored.",
  ),
  blockedBy: z
    .array(TicketKey)
    .optional()
    .describe("Keys of the tickets that block this one, in any project. Replaces the list."),
  ifUpdatedAt: Timestamp.optional().describe(
    "The ticket's `updatedAt` from `status`: the edit is refused if it changed since.",
  ),
};

const CommentInput = { ticket: Key, body: z.string().trim().min(1) };

/** The route's question fields (`NewQuestion`), so the tool takes what the ticket page sends. */
const AskInput = {
  ticket: Key,
  text: NewQuestion.shape.text.describe("The question, one plain sentence ending in `?`."),
  options: NewQuestion.shape.options
    .optional()
    .describe("Answers Andy can pick with one click; empty or left out: free text only."),
  suggestedAnswer: NewQuestion.shape.suggestedAnswer
    .optional()
    .describe("The answer you'd pick, shown first; null or left out: none."),
};

const ParentInput = {
  ticket: Key,
  parent: TicketKey.nullable().describe("An epic's key in the same project; null removes it."),
};

const AcceptAssumptionInput = {
  ticket: Key,
  assumptionId: z
    .string()
    .min(1)
    .max(80)
    .describe("An `id` from the ticket's refineAssumptions: a gap held by a question cap."),
};

const ReorderInput = {
  ticket: Key,
  above: TicketKey.optional().describe("Place directly above this ticket."),
  below: TicketKey.optional().describe("Place directly below this ticket."),
};

/** Every ticket of the project: through the snapshot when the app passes it (AI-318). */
function listProjectTickets(deps: ToolDeps, projectId: string) {
  return deps.tickets ? deps.tickets.list(projectId) : deps.tracker.listTickets(projectId);
}

/**
 * `status` for a ticket with the status line the UI shows; an epic also gets its children and
 * roll-up (AI-85), the same the epic panel reads.
 */
export async function statusLineOf<S extends TicketStatus>(
  deps: ToolDeps,
  status: S,
  /** The ticket's agent tasks, when the caller already read them (AI-222: no second read). */
  ticketRuns?: AgentTask[],
) {
  const { ticket, questions } = status;
  // An epic's roll-up needs its project; any other ticket reads only what its line names (AI-222).
  const tickets =
    ticket.type === "epic"
      ? await listProjectTickets(deps, ticket.projectId)
      : await statusLineTickets(deps.tracker, ticket);
  const open = questions.filter((q) => q.status === "open").length;
  // AI-549: what its open PR waits on, the same words as its board card.
  // Read once for the status line and the workflow strip (AI-222: reads stay flat).
  const [runs, events, project, prWait] = await Promise.all([
    ticketRuns ?? deps.runs.list(ticket.projectId, ticket.id),
    deps.tracker.listEvents(ticket.projectId, ticket.id),
    deps.tracker.getProject(ticket.projectId),
    prWaitOf(deps, ticket),
  ]);
  const [line, epic, workflow] = await Promise.all([
    lineFor(deps, ticket, tickets, open, status.worker, runs, prWait, {
      events,
      project,
    }),
    ticket.type === "epic"
      ? readEpicRollup(
          ticket,
          tickets,
          (p, ids) => deps.costs?.forTickets(p, ids) ?? Promise.resolve(NO_STORED_COSTS),
          (p) => listProjectTickets(deps, p).catch(() => []),
        )
      : Promise.resolve(undefined),
    // AI-536: a failed workflow read costs the strip, never `status`.
    workflowOf(deps, ticket, project, tickets, runs, questions, events).catch(() => null),
  ]);
  // ADR-0164: the epic's state, as the roadmap and milestone page name it.
  return {
    ...status,
    // AI-910: the stage Andy sees beside the stored one, and Working's sub-step.
    ...shownStageFields({
      stage: ticket.stage,
      upNextRank: ticket.upNextRank,
      refining: runs.some((r) => isRefining(r)),
    }),
    statusLine: line,
    // AI-536: the workflow strip the ticket page shows: steps, who acts next, what runs now.
    workflow,
    prWait,
    // AI-444, AI-473: why it was flagged and what to do, in the ticket page's words.
    needsYou: await adviceWithLinks(deps, ticket, reposReader(deps)),
    // AI-941: a platform fix's change record: did it help? Null for any other ticket.
    changeRecord: await changeRecordOf(deps, ticket),
    ...(epic && {
      epic: {
        ...epic,
        state: epicStateOf(ticket.stage),
        // AI-860: each child's state, what it waits on and its place in the merge queue.
        children: await childrenWithWaits(deps, project, tickets, epic.children),
      },
    }),
  };
}

/** A platform fix ticket's change record (AI-941), when its measured project is readable. */
async function changeRecordOf(deps: ToolDeps, ticket: Ticket) {
  if (!deps.changeRecords || !isPlatformFix(ticket)) return null;
  const record = await deps.changeRecords.get(
    ticket.projectId,
    changeRecordId({ ticketId: ticket.id }),
  );
  return record && (await deps.projectAccess.canRead(deps.actor, record.projectId)) ? record : null;
}

/** The ticket page's workflow strip (AI-536), from the same facts it reads. Null: no project. */
async function workflowOf(
  deps: ToolDeps,
  ticket: Ticket,
  project: Project | null,
  tickets: readonly Ticket[],
  runs: readonly AgentTask[],
  questions: TicketStatus["questions"],
  events: readonly TicketEvent[],
) {
  const epic = ticket.type === "epic";
  const [breakdown, milestones] = await Promise.all([
    epic && ticket.parentId === null && deps.breakdowns
      ? deps.breakdowns.get(ticket.projectId, ticket.id).then((b) => b.breakdown)
      : Promise.resolve(null),
    epic && deps.milestones?.list ? deps.milestones.list(ticket.projectId) : Promise.resolve([]),
  ]);
  if (!project) return null;
  return subjectWorkflow(
    {
      ticket,
      project,
      tickets,
      runs,
      questions,
      breakdown,
      milestones,
      pr: latestPullRequestLink(events),
    },
    new Date(),
  );
}

/** What the ticket's open PR waits on (AI-549); null without the reader or when a read fails. */
async function prWaitOf(deps: ToolDeps, ticket: Ticket): Promise<PrWait | null> {
  if (!deps.prWaits) return null;
  try {
    return await deps.prWaits.forTicket(ticket);
  } catch (err) {
    console.error(
      JSON.stringify({
        severity: "WARNING",
        message: "status: pr wait read failed",
        ticket: ticket.key,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return null;
  }
}

/** A project's repos, read once per call (AI-505: one read for many inbox cards). */
type ReposOf = (projectId: string) => Promise<readonly string[]>;
function reposReader(deps: ToolDeps): ReposOf {
  const seen = new Map<string, Promise<readonly string[]>>();
  return (id) => {
    const read = seen.get(id) ?? deps.tracker.getProject(id).then((p) => p?.repos ?? []);
    seen.set(id, read);
    return read;
  };
}

/**
 * The Needs-you advice with where it is settled (AI-505): the PR for a cause on the PR, the task's
 * log, as the ticket page's box links them, and the box's one primary action (AI-533). Reads the history only for a cause on the PR, and
 * only when `readPr` (the inbox: its detailed cards).
 */
async function adviceWithLinks(deps: ToolDeps, ticket: Ticket, repos: ReposOf, readPr = true) {
  const advice = needsYouAdvice(ticket);
  if (!advice) return null;
  const withPr = (pr: { number: number; url: string } | null) => ({
    ...advice,
    action: needsYouAction(advice, pr),
    links: needsYouLinks(advice, pr),
  });
  if (!readPr || !adviceNeedsPr(advice)) return withPr(null);
  const [events, projectRepos] = await Promise.all([
    deps.tracker.listEvents(ticket.projectId, ticket.id),
    repos(ticket.projectId),
  ]);
  return withPr(linkedPullRequest(events, projectRepos));
}

async function lineFor(
  deps: ToolDeps,
  ticket: Ticket,
  tickets: readonly Ticket[],
  openQuestions: number,
  worker?: Worker,
  ticketRuns?: AgentTask[],
  prWait: PrWait | null = null,
  /** The ticket's history and project, when the caller already read them (AI-536). */
  read?: { events: TicketEvent[]; project: Project | null },
) {
  const projectRead = read
    ? Promise.resolve(read.project)
    : deps.tracker.getProject(ticket.projectId);
  const [runs, events, inFlight, milestoneHold, project] = await Promise.all([
    ticketRuns ?? deps.runs.list(ticket.projectId, ticket.id),
    read?.events ?? deps.tracker.listEvents(ticket.projectId, ticket.id),
    deps.runs.inFlight(ticket.projectId),
    projectRead.then((project) =>
      ticketMilestoneHold(
        deps.tracker,
        deps.milestones ?? null,
        ticket,
        tickets,
        project ? milestoneOrderOf(project, deps.tracker) : null,
      ),
    ),
    projectRead,
  ]);
  const facts = {
    // AI-725: auto-build's size limit, only while auto-build is on.
    autoBuildMaxSize: project?.autoBuild ? project.autoBuildMaxSize : null,
    tickets,
    runs,
    events,
    openQuestions,
    worker,
    inFlight,
    milestoneHold,
    prWait,
  };
  return ticketStatusLine(ticket, facts, new Date());
}

/** A decision as MCP returns it: its rows by id, not whole. */
function decisionsView({ shown, more }: NeedsYouDecisions) {
  return {
    shown: shown.map(({ rows, ...d }) => ({ ...d, rowIds: rows.map((r) => r.id) })),
    more,
  };
}

/** The inbox in the domain's order (`inboxCards`), one card per ticket. */
export async function listNeedsMe(deps: ToolDeps) {
  // As the inbox does: reading alerts may start due security bumps (AI-518).
  const waiting = await readWaiting(
    deps,
    deps.actor,
    (id) => deps.projectAccess.canRead(deps.actor, id),
    { startBumps: true },
  );
  const { inbox } = waiting;
  const why = await whyYouReader(deps);
  const { active, stale } = inboxCards(inbox);
  const ordered = [...active, ...stale];
  const repos = reposReader(deps);
  const cards = await Promise.all(
    ordered.map(async (card, index) => {
      // One read per card, not one project list per card's project (AI-222).
      const ticket =
        card.ticket ??
        (card.ticketId ? await deps.tracker.getTicket(card.projectId, card.ticketId) : null) ??
        undefined;
      const detailed = ticket && index < MAX_INBOX_CARD_DETAILS;
      const tickets = detailed ? await statusLineTickets(deps.tracker, ticket) : [];
      return {
        ticket: ticket ? summary(ticket) : null,
        stale: stale.includes(card),
        // AI-683: the inbox group it is listed under (stale ones under Stale, last).
        group: card.group,
        // AI-1058: a platform rollout's row names each project whose ticket for it needs Andy.
        ...rolloutView(card.rollout),
        // AI-444, AI-473: the inbox row's reason and next step for a flagged ticket.
        needsYou: ticket ? await adviceWithLinks(deps, ticket, repos, !!detailed) : null,
        statusLine: detailed ? await lineFor(deps, ticket, tickets, card.questions.length) : null,
        // AI-1055: the same question on sibling tickets of its epic, settled with `siblings`.
        questions: card.questions.map((q) => ({
          ...questionView(ticket?.key ?? null)(q),
          ...(card.alsoAsked?.[q.id]
            ? {
                alsoAskedOn: card.alsoAsked[q.id]?.map((s) => ({
                  questionId: s.question.id,
                  ticket: s.ticket?.key ?? null,
                })),
              }
            : {}),
        })),
        ...(ticket
          ? why(card.projectId, {
              type: "ticket",
              ticket,
              openQuestions: card.questions.length,
              questions: card.questions,
            })
          : {}),
      };
    }),
  );
  // AI-526: each question a waiting breakdown asked names the drafted tickets it changes (1-based,
  // as the epic page numbers them), on the breakdown and on the epic's card. AI-568: the links are
  // read from the question's wording, and the output says so.
  const withLinks = waiting.epicBreakdowns.map((w) => ({
    ...w,
    questionTickets: draftedTicketsByQuestion(w.breakdown),
    questionTicketsNote: INFERRED_LINKS,
  }));
  const changes = new Map(
    withLinks.flatMap((w) => w.questionTickets.map((q) => [q.questionId, q.tickets] as const)),
  );
  const allCards = cards.map((card) => ({
    ...card,
    questions: card.questions.map((q) => {
      const tickets = changes.get(q.id);
      return tickets
        ? { ...q, changesDraftedTickets: tickets, changesDraftedTicketsNote: INFERRED_LINKS }
        : q;
    }),
  }));
  // AI-535: an epic whose breakdown waits is one row, as in the inbox: its open questions ride on
  // the breakdown (`questions`), and it has no card of its own.
  const breakdownEpics = new Set(withLinks.map((w) => w.epicId));
  const linkedCards = allCards.filter((_, i) => !breakdownEpics.has(ordered[i]?.ticketId ?? ""));
  const epicBreakdowns = withLinks.map((w) => {
    const questions = allCards[ordered.findIndex((c) => c.ticketId === w.epicId)]?.questions ?? [];
    const open = new Set(questions.map((q) => q.id));
    const requiredOpen = requiredOpenOf(w.breakdown, open);
    return {
      ...w,
      questions,
      ...why(w.projectId, { type: "breakdown", breakdown: w.breakdown, requiredOpen }),
    };
  });
  const security = { type: "security" } as const;
  return {
    // The same numbers as the header, side nav, inbox heading and What's next: one per inbox row
    // with an action (AI-347, AI-478, AI-539).
    counts: countsView(waiting.counts),
    // AI-1052: the inbox's ranked decisions, in its order, as the daily email leads with them.
    decisions: decisionsView(decisionsOf(waiting)),
    cards: linkedCards,
    // Every open question, a waiting breakdown's included.
    questions: allCards.flatMap((c) => c.questions),
    tickets: await withWorkers(deps, inbox.tickets),
    // AI-721: every item below carries `whyYou` while its project's Autopilot is on.
    // AI-383: epics' drafted tickets waiting for approve_epic_breakdown or reject_epic_breakdown.
    epicBreakdowns,
    // AI-774: plan changes waiting for Andy, one per project; owner-only.
    planChanges: waiting.planChanges,
    // AI-901: halting blockers with no row of their own, pinned first ("Blocking all work").
    criticalBlockers: waiting.criticalBlockers,
    // AI-778: one row per project with weekly-review section proposals (`list_section_changes`).
    sectionProposals: waiting.sectionProposals,
    // AI-218: the same list as the inbox's "Waiting for your merge".
    waitingMerges: {
      ...waiting.waitingMerges,
      merges: waiting.waitingMerges.merges.map((m) => ({
        ...m,
        ...why(m.projectId, { type: "merge", reasons: m.reasons, ticketTitle: m.ticketTitle }),
      })),
    },
    // AI-498: the same list as the inbox's "Security alerts"; AI-514: `groups` are its rows.
    dependencyAlerts: {
      ...waiting.dependencyAlerts,
      groups: waiting.dependencyAlerts.groups.map((g) => ({
        ...g,
        ...why(g.projectId, security),
      })),
      problems: waiting.dependencyAlerts.problems.map((p) => ({
        ...p,
        ...why(p.projectId, security),
      })),
    },
    // AI-591: the inbox's "Reviews" rows: a weekly type's Run now is run_system_review.
    systemReviewAlerts: waiting.systemReviewAlerts.map((r) => ({
      ...r,
      ...why(r.projectId, security),
    })),
    // AI-539: pending config proposals (accept_config_change / reject_config_change) and a new
    // project's epics with no stories yet (start_epic_breakdown), as the inbox lists them.
    configProposals: waiting.configProposals.map((c) => ({
      ...c,
      ...why(c.projectId, { type: "config_change", change: c }),
    })),
    epicsToBreakDown: waiting.epicsToBreakDown.map((e) => ({
      ...e,
      ...why(e.projectId, { type: "epic_to_break_down" }),
    })),
  };
}

/**
 * "Why you" for `list_needs_me` (AI-721): each project's Autopilot switch and log, read once per
 * call (one log read per project with Autopilot on); an unreadable log shows no line.
 */
async function whyYouReader(deps: ToolDeps) {
  const contexts = new Map<string, WhyContext>();
  const autopilot = deps.autopilot;
  if (autopilot) {
    const now = new Date();
    const projects = (await deps.tracker.listProjects()).filter((p) => p.autopilot);
    await Promise.all(
      projects.map(async (p) => {
        try {
          const view = await autopilot.view(p.id);
          if (view.enabled) {
            contexts.set(p.id, whyContext(true, view, now, p.autoRefine, toleranceOf(p)));
          }
        } catch {
          // Left out: the item shows no "Why you" rather than a wrong one.
        }
      }),
    );
  }
  // Spread into an item: `whyYou` only while its project's Autopilot is on, so with it off every
  // list reads exactly as the inbox route's.
  return (projectId: string | null, item: WhyYouItem): { whyYou?: WhyYou } => {
    const ctx = projectId ? contexts.get(projectId) : undefined;
    const why = ctx ? whyYou(item, ctx) : null;
    return why ? { whyYou: why } : {};
  };
}

const questionView = (ticket: string | null) => (q: InboxCard["questions"][number]) => ({
  id: q.id,
  ticket,
  // AI-73: the question line first, then context, choices with consequences, recommendation.
  // Questions stored before AI-73 have null/empty ones and read as before from the fields below.
  question: q.text,
  context: q.context,
  choices: q.choices,
  recommendation: q.recommendation,
  text: q.text,
  options: q.options,
  suggestedAnswer: q.suggestedAnswer,
  assumptions: q.assumptions,
  urgency: q.urgency,
  // Agent-written text is untrusted (threat model R15): say which run asked.
  askedByRun: q.runId,
  createdAt: q.createdAt,
});

export function registerTicketTools(server: McpServer, deps: ToolDeps): void {
  const { service } = deps;

  server.registerTool(
    "edit_ticket",
    {
      description:
        "Edits a ticket's fields, as the ticket page does. Only the fields given change; lists replace the whole list. An epic's `acceptanceCriteria` are its Done-when list. Also sets Needs-you (`needsAttention`) and the risk and confidence scores with their reasons, and marks it Urgent (`urgent`). Re-checks the Ready checklist.",
      inputSchema: EditInput,
      _meta: CHAT_ACTION_META,
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ ticket, blockedBy, ifUpdatedAt, ...fields }) =>
      run(async () => {
        if (blockedBy === undefined && Object.values(fields).every((v) => v === undefined)) {
          throw new DomainError("invalid_reference", "give at least one field to edit");
        }
        const found = await service.findByKey(ticket);
        const edits = blockedBy ? { ...fields, blockedBy } : fields;
        const updated = await service.update(
          found.projectId,
          found.id,
          edits,
          deps.actor,
          ifUpdatedAt,
        );
        return { ticket: summary(updated) };
      }),
  );

  server.registerTool(
    "comment_ticket",
    {
      description: "Adds a comment to a ticket's history, as Andy.",
      inputSchema: CommentInput,
      _meta: CHAT_ACTION_META,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    ({ ticket, body }) =>
      run(async () => {
        const found = await service.findByKey(ticket);
        return { comment: await service.comment(found.projectId, found.id, body, deps.actor) };
      }),
  );

  // AI-290: the ticket page's "Ask a question" (POST …/tickets/{id}/questions), same service call.
  server.registerTool(
    "ask_question",
    {
      description:
        "Asks an open question on a ticket, as the signed-in user: the ticket is flagged Needs-you and can't move to Ready until it is answered, as on the ticket page. Refused for a cancelled ticket. Answer it with answer_question.",
      inputSchema: AskInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    ({ ticket, text, options, suggestedAnswer }) =>
      run(async () => {
        const found = await service.findByKey(ticket);
        const question = await service.ask(
          found.projectId,
          found.id,
          {
            text,
            ...(options === undefined ? {} : { options }),
            ...(suggestedAnswer === undefined ? {} : { suggestedAnswer }),
          },
          deps.actor,
        );
        return { ticket: found.key, question };
      }),
  );

  server.registerTool(
    "set_ticket_parent",
    {
      description:
        "Puts a ticket under an epic in the same project, or removes it from its epic with `parent: null`.",
      inputSchema: ParentInput,
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ ticket, parent }) =>
      run(async () => ({
        ticket: summary(await service.reparentByKey(ticket, parent, deps.actor)),
      })),
  );

  server.registerTool(
    "accept_assumption",
    {
      description:
        "Accepts a held gap (AI-75): one of refine's costly assumptions held back by a question cap, shown in `status` readiness as a held question. The ticket goes on with the assumption as written and moves to Ready when nothing else is missing. The other choice is `promote_assumption`, which asks it.",
      inputSchema: AcceptAssumptionInput,
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    ({ ticket, assumptionId }) =>
      run(async () => {
        const found = await service.findByKey(ticket);
        const accepted = await service.acceptAssumption(
          found.projectId,
          found.id,
          assumptionId,
          deps.actor,
        );
        return { ticket: summary(accepted) };
      }),
  );

  server.registerTool(
    "reorder_ticket",
    {
      description:
        "Moves a ticket within its lane, directly above or below another ticket in that lane; order is priority. Give exactly one of `above` or `below`. Up next and Ideas are separate lanes. A top-level epic moves among its milestone's top-level epics (or No milestone's), whatever their stages: the roadmap and milestone page order.",
      inputSchema: ReorderInput,
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ ticket, above, below }) =>
      run(async () => {
        if ((above === undefined) === (below === undefined)) {
          throw new DomainError("invalid_reference", "give exactly one of `above` or `below`");
        }
        const anchor = above !== undefined ? { above } : { below: below! };
        return { ticket: summary(await service.reorderByKey(ticket, anchor, deps.actor)) };
      }),
  );
}

/** Flagged tickets with their resolved worker (ADR-0082). */
async function withWorkers(deps: ToolDeps, tickets: Ticket[]) {
  const workers = await deps.service.workersFor(tickets);
  return tickets.map((t) => ({ ...summary(t), worker: workers.get(t.id) }));
}

/** AI-568: what the MCP says beside question-to-ticket links, which the web marks the same way. */
const INFERRED_LINKS =
  "Read from each question's wording (the draft has no field for it), so a link can be missing or wrong.";

/** AI-526: for each question a breakdown asked, the drafted tickets it changes (1-based numbers). */
function draftedTicketsByQuestion(breakdown: EpicBreakdown) {
  const links = breakdownQuestionTickets(breakdown.proposal);
  return breakdown.questionIds.map((questionId, i) => ({
    questionId,
    tickets: (links[i] ?? []).map((t) => ({
      number: t + 1,
      title: breakdown.proposal.tickets[t]?.title ?? "",
    })),
  }));
}
