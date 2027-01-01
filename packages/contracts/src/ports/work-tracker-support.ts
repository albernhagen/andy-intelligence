import type {
  AdrHold,
  AdrHoldRequest,
  AdrHoldResult,
  EventActor,
  Project,
  Question,
  Ticket,
  TicketEvent,
} from "../entities";
import {
  EPIC_RUNS_AT_ONCE_DEFAULT,
  QuestionId,
  RUNS_AT_ONCE_DEFAULT,
  SCORER_SAMPLE_RATE_DEFAULT,
} from "../entities";
import { milestoneTargetProblem } from "../entities/milestone";
import { DEFAULT_PROJECT_SYSTEM_REVIEWS } from "../entities/system-review";
import {
  NewProject,
  NewQuestion,
  NewTicket,
  TicketChange,
  WorkTrackerError,
  type TicketFields,
} from "./work-tracker";

/**
 * Pure helpers shared by every WorkTracker adapter, so they build records and history the
 * same way. Adapters own only storage and atomicity.
 */

export function projectIdFor(key: string): string {
  return key.toLowerCase();
}

export function buildProject(input: NewProject): Project {
  const p = NewProject.parse(input);
  return {
    ...p,
    id: projectIdFor(p.key),
    gcpDevProjectId: null,
    gcpProdProjectId: null,
    monthlyBudgetUsd: null,
    enabled: true,
    autoRefine: true,
    autoBump: true,
    autoCatchUp: true,
    autopilot: true,
    autoPlan: true,
    autoPlanState: null,
    systemReviews: { ...DEFAULT_PROJECT_SYSTEM_REVIEWS },
    autoBuild: false,
    buildEnabled: false,
    buildEnabledBy: null,
    buildEnabledAt: null,
    dailyQuestionCap: 5,
    defaultWorker: "agent",
    environments: "prod-only",
    deployKind: "none",
    deployWorkflow: null,
    deployUrl: null,
    alertIdentity: null,
    checkCommands: [],
    e2eCommand: "",
    detectedChecks: null,
    spendCaps: {},
    autoMerge: "s-and-m",
    // AI-776 (ADR-0277): new projects start on Autopilot, so PRs merge when green.
    mergeMode: "all-clean",
    runsAtOnce: RUNS_AT_ONCE_DEFAULT,
    parallelBuilds: false,
    epicRunsAtOnce: EPIC_RUNS_AT_ONCE_DEFAULT,
    dispatchPriority: "normal",
    paused: false,
    milestonesInOrder: false,
    // AI-1015: a new project's Tolerance is size up to M.
    autoBuildMaxSize: "M",
    toleranceDrop: null,
    toleranceDropLog: [],
    outcomeLimits: {},
    scorerSampleRate: SCORER_SAMPLE_RATE_DEFAULT,
    lastDispatch: null,
    emailNotifications: true,
    refineChat: null,
    setupMarks: {},
    sectionConfirmations: {},
    pendingSectionChanges: [],
    docsPullRequest: null,
    docFixesHeldUntil: null,
    docFixSend: null,
    docFixesPrivateAt: null,
    firstFill: null,
    planChange: null,
    sectionChat: null,
    sectionChatProposals: [],
    logoUpdatedAt: null,
  };
}

/** Rank sorts lexically; zero-padded ticket numbers keep creation order until M4: Epics + ticket board adds reordering. */
export function rankFor(ticketNumber: number): string {
  return String(ticketNumber).padStart(10, "0");
}

/**
 * Rank order: plain code-unit comparison, never `localeCompare`, whose order depends on the
 * locale. Every place that sorts tickets uses this, so the board, the API and storage agree.
 */
export function compareRanks(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

let lastMs = 0;
let sameMsSeq = 0;

/**
 * Event ids sort in write order: zero-padded epoch ms, then a per-process sequence for writes
 * in the same millisecond, then a random suffix so two instances never collide. Order across
 * instances within one millisecond is arbitrary (fine for a single user).
 */
export function eventId(at: Date): string {
  const ms = at.getTime();
  sameMsSeq = ms === lastMs ? sameMsSeq + 1 : 0;
  lastMs = ms;
  const seq = String(sameMsSeq).padStart(6, "0");
  return `${String(ms).padStart(15, "0")}-${seq}-${crypto.randomUUID().slice(0, 8)}`;
}

export function event(
  ticket: Pick<Ticket, "id">,
  kind: TicketEvent["kind"],
  actor: EventActor,
  at: Date,
  body: string | null,
  data: Record<string, unknown> = {},
): TicketEvent {
  const runId = actor.startsWith("agent:") ? actor.slice("agent:".length) : null;
  return {
    id: eventId(at),
    ticketId: ticket.id,
    kind,
    actor,
    runId,
    body,
    data,
    createdAt: at.toISOString(),
  };
}

export function buildTicket(
  project: Project,
  ticketNumber: number,
  input: NewTicket,
  actor: EventActor,
  at: Date,
): { ticket: Ticket; events: TicketEvent[] } {
  const t = NewTicket.parse(input);
  const byPerson = isPersonActor(actor);
  if (!byPerson && t.needsAttention && !t.needsYouReason) {
    throw new Error(`${actor} made a Needs-you ticket without a reason (ADR-0189)`);
  }
  const now = at.toISOString();
  const ticket: Ticket = {
    ...t,
    id: crypto.randomUUID(),
    projectId: project.id,
    key: `${project.key}-${ticketNumber}`,
    stage: "backlog",
    rank: rankFor(ticketNumber),
    archived: false,
    upNextRank: null,
    upNextAt: null,
    queuedStep: null,
    queuedAt: null,
    sentBackReason: null,
    needsYouReason: t.needsAttention ? t.needsYouReason : null,
    refineAssumptions: [],
    milestoneId: null,
    urgent: false,
    verification: null,
    postDeployCriteria: null,
    risk: null,
    riskReason: null,
    confidence: null,
    confidenceReason: null,
    productImpact: null,
    productImpactReason: null,
    architectureImpact: null,
    architectureImpactReason: null,
    createdAt: now,
    updatedAt: now,
  };
  return { ticket, events: [event(ticket, "created", actor, at, null, { key: ticket.key })] };
}

/** A person's write (the owner, a user): not the system, an agent or Autopilot (AI-719). */
export function isPersonActor(actor: EventActor): boolean {
  return actor !== "system" && actor !== "autopilot" && !actor.startsWith("agent:");
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Applies a change; returns the new ticket and its events (none when nothing changed). */
export function applyTicketChange(
  current: Ticket,
  input: TicketChange,
  actor: EventActor,
  at: Date,
): { ticket: Ticket; events: TicketEvent[] } {
  const change = TicketChange.parse(input);
  if (change.ifUpdatedAt && change.ifUpdatedAt !== current.updatedAt) {
    throw new WorkTrackerError("conflict", `ticket ${current.key} changed since it was read`);
  }

  // Stage rules every write path shares (ADR-0075): only Backlog has an Up-next place, and a Done
  // ticket can't wait on Andy.
  const fields: TicketFields = { ...change.fields };
  if (change.stage && change.stage.to !== current.stage) {
    if (change.stage.to !== "backlog") Object.assign(fields, { upNextRank: null, upNextAt: null });
    if (change.stage.to === "done") fields.needsAttention = false;
    // AI-899: a finished ticket has nothing left to start. AI-857: the integrator's waiting start
    // on an epic is for after Done, so closing the epic keeps it.
    const integrates = current.queuedStep === "integrate" && change.stage.to === "done";
    if ((change.stage.to === "done" && !integrates) || change.stage.to === "cancelled") {
      Object.assign(fields, { queuedStep: null, queuedAt: null });
    }
    // ADR-0239: how a verify verdict moved it belongs to that move only.
    if (fields.verification === undefined) fields.verification = null;
  }
  // ADR-0177: the stored reason belongs to one flag. A write of the flag without a reason drops
  // it, on every write path: the flag was cleared, or the system flagged the ticket for another
  // cause. Only a person writing the same value again (an edit that resends the flag) keeps it.
  const byPerson = isPersonActor(actor);
  if (
    fields.needsAttention !== undefined &&
    fields.needsYouReason === undefined &&
    !(byPerson && fields.needsAttention === current.needsAttention)
  ) {
    fields.needsYouReason = null;
  }

  // ADR-0189 (Andy, 2026-12-02): nothing flags Andy without a why and a next step. The system
  // and agents always store a reason with the flag; only a person may flag without one.
  if (!byPerson && fields.needsAttention === true && !fields.needsYouReason) {
    throw new Error(
      `ticket ${current.key}: ${actor} flagged it Needs-you without a reason (ADR-0189)`,
    );
  }
  // AI-719: nor may it drop the reason and leave the flag up (MEDI-15 sat flagged with none).
  if (
    !byPerson &&
    fields.needsYouReason === null &&
    fields.needsAttention === undefined &&
    current.needsAttention
  ) {
    throw new Error(
      `ticket ${current.key}: ${actor} dropped its Needs-you reason but left the flag (ADR-0189)`,
    );
  }

  const diff: Record<string, { from: unknown; to: unknown }> = {};
  for (const [field, to] of Object.entries(fields) as [keyof TicketFields, unknown][]) {
    if (to !== undefined && !same(current[field], to)) diff[field] = { from: current[field], to };
  }

  const events: TicketEvent[] = [];
  let next: Ticket = { ...current };
  if (Object.keys(diff).length > 0) {
    next = { ...next, ...fields } as Ticket;
    events.push(event(current, "fields_changed", actor, at, null, { diff }));
  }
  if (change.stage && change.stage.to !== current.stage) {
    const { to, forced, reason } = change.stage;
    events.push(
      event(current, "stage_changed", actor, at, reason, {
        from: current.stage,
        to,
        forced,
      }),
    );
    next.stage = to;
  }
  // ADR-0131: only a top-level epic holds a milestone, on every write path.
  const milestoneProblem = next.milestoneId ? milestoneTargetProblem(next) : null;
  if (milestoneProblem) throw new WorkTrackerError("conflict", milestoneProblem);
  if (events.length > 0) next.updatedAt = at.toISOString();
  return { ticket: next, events };
}

/**
 * A new open question. With `runId` (questions an agent run asked) the id is derived from the
 * run and the question's position, so writing the same run's questions twice hits the same ids.
 */
export function buildQuestion(
  ticket: Ticket,
  input: NewQuestion,
  at: Date,
  from: { runId: string; index: number } | null = null,
): Question {
  const q = NewQuestion.parse(input);
  return {
    ...q,
    // Parsed so a run id that can't form a sendable question id fails here, not when Andy answers.
    id: QuestionId.parse(from ? runQuestionId(from.runId, from.index) : crypto.randomUUID()),
    runId: from?.runId ?? null,
    projectId: ticket.projectId,
    ticketId: ticket.id,
    status: "open",
    answer: null,
    answeredVia: null,
    createdAt: at.toISOString(),
    answeredAt: null,
  };
}

/** Id of a run's n-th question (0-based); deterministic, so per-run writes are idempotent. */
export function runQuestionId(runId: string, index: number): string {
  return `${runId}-q${index + 1}`;
}

export function notFound(what: string, id: string): WorkTrackerError {
  return new WorkTrackerError("not_found", `${what} not found: ${id}`);
}

/** `updateProject`'s `ifCurrent` answered false: the project moved since the caller read it. */
export function projectChanged(projectId: string): WorkTrackerError {
  return new WorkTrackerError("conflict", `project ${projectId} changed since it was read`);
}

/** A project's ADR counter as stored: the last number handed out and the sessions' holds. */
export interface AdrCounterState {
  last: number;
  holds: AdrHold[];
}

/**
 * `holdAdrNumber`'s rule, shared by every adapter (AI-384): drop expired holds, refuse at a cap,
 * else take the next number above `atLeast` and `last` and record the hold. Pure: the adapter
 * reads and writes the state in one transaction.
 */
export function applyAdrHold(
  state: AdrCounterState,
  atLeast: number,
  req: AdrHoldRequest,
): { state: AdrCounterState; result: AdrHoldResult } {
  const open = state.holds.filter((h) => h.expiresAt > req.now);
  const mine = open.filter((h) => h.holder === req.holder);
  if (mine.length >= req.perHolder) {
    return {
      state: { ...state, holds: open },
      result: { ok: false, reason: "holder_cap", open: mine },
    };
  }
  if (open.length >= req.perProject) {
    return { state: { ...state, holds: open }, result: { ok: false, reason: "project_cap", open } };
  }
  const number = Math.max(atLeast, state.last) + 1;
  const hold: AdrHold = {
    number,
    holder: req.holder,
    reservedAt: req.now,
    expiresAt: req.expiresAt,
  };
  return { state: { last: number, holds: [...open, hold] }, result: { ok: true, hold } };
}

/** `releaseAdrHolds`' rule: the holder's holds go; `last` stays, so no number is reissued. */
export function releaseAdrHoldsFrom(
  state: AdrCounterState,
  holder: string,
): { state: AdrCounterState; released: number[] } {
  const released = state.holds.filter((h) => h.holder === holder).map((h) => h.number);
  return { state: { ...state, holds: state.holds.filter((h) => h.holder !== holder) }, released };
}
