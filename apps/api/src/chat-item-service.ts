import {
  ITEM_CHAT_LIMITS,
  WorkTrackerError,
  type ChatAnchorRef,
  type ChatEvent,
  type ChatProposal,
  type ChatProposalSettled,
  type ChatReadTools,
  type EventActor,
  type ItemChatStore,
  type ItemStoredChat,
  type ItemChatTurnResult,
  type ItemChatView,
  type MilestoneStore,
  type RunStore,
  type WorkTracker,
} from "@andy/contracts";
import {
  CHAT_STEPS,
  chatAnchorOf,
  checkChatProposals,
  proposeActionsTool,
  DomainError,
  ITEM_CHAT_SYSTEM,
  itemChatContext,
  itemChatMessages,
  itemChatRefusal,
  requireCan,
  type ItemChatContextInput,
} from "@andy/domain";
import { randomUUID } from "node:crypto";
import type { ChatActionCatalog } from "./chat-actions";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * Chat with Andy Intelligence (AI-645, ADR-0234): the drawer's chat, one stored conversation per
 * anchor (`project`, `ticket:<KEY>`, `run:<id>`, `milestone:<id>`). Each turn reads the anchor
 * again, builds its context pack (fields, why it needs Andy, the newest ticket events, the latest
 * agent task's report, the PR) and runs one inline turn through the chat gateway on step `chat`.
 * Inside the turn the model may call read tools (AI-648: `chat-read-tools.ts`), run as the
 * caller. Owner only.
 *
 * Actions (AI-646): the model can only propose, through the `propose_actions` output tool. Each
 * proposal is checked against the tool's own input schema and stored on the conversation
 * (`proposed`, or `dropped` with the reason); nothing runs. Andy's Confirm (`settle`) runs the
 * tool's MCP handler as Andy (`ChatActionCatalog`), refused as stale when the anchor changed since
 * the proposal; the outcome is stored on the proposal, which the next turn's context shows.
 *
 * The anchor must be in the project the caller named: a ticket by key in that project, a run or
 * milestone whose project is it. Anything else reads as not found, as a project the caller can't
 * read does (the `/api` and MCP project-access checks run first, AI-252).
 *
 * Caps (ADR-0028): `ITEM_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn and one turn in flight per project. The turn itself is `storedChatTurn`.
 */

const OFF_NO_GATEWAY = "chat needs the spend ledger and a chat model";
const STALE =
  "this proposal is stale: the item changed after it was proposed. Ask again for a new one";
const FAILED = {
  kind: "failed",
  reason: "the chat changed just now: send your message again",
} as const;
const UNRECORDED =
  "its outcome was never recorded: check the item before asking for this action again";
/** How long a confirm may hold a proposal (`confirming`) before Andy can close it. */
export const CLAIM_TIMEOUT_MS = 10 * 60_000;
const L = ITEM_CHAT_LIMITS;

/** What the turn sends: the context pack's parts and the drawer's label. */
interface Resolved {
  label: string;
  context: ItemChatContextInput;
  /** The anchor's version now (a ticket's or milestone's `updatedAt`, a run's status); null: project. */
  version: string | null;
}

/** The chat actions for one caller (AI-646). */
export type ChatActionsFor = (actor: EventActor) => ChatActionCatalog;

/** What the service reads the anchor from, and where it stores the conversations. */
export interface ItemChatStores {
  tracker: Pick<
    WorkTracker,
    "getProject" | "getTicketByKey" | "getTicket" | "listEvents" | "getLatestPullRequest"
  >;
  runs: Pick<RunStore, "get" | "listForTicket">;
  /** Null: no milestone store in this deployment; a milestone anchor reads as not found. */
  milestones: Pick<MilestoneStore, "get"> | null;
  chats: ItemChatStore;
}

export class ItemChatService {
  private readonly tracker: ItemChatStores["tracker"];
  private readonly runs: ItemChatStores["runs"];
  private readonly milestones: ItemChatStores["milestones"];
  private readonly store: ItemChatStore;

  constructor(
    stores: ItemChatStores,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
    /** Null: no actions; the chat only replies. */
    private readonly actions: ChatActionsFor | null = null,
    /** AI-648: the read tools a turn may call, as `actor`; null: none. */
    private readonly readTools: ((actor: EventActor) => ChatReadTools) | null = null,
  ) {
    this.tracker = stores.tracker;
    this.runs = stores.runs;
    this.milestones = stores.milestones;
    this.store = stores.chats;
  }

  /** The anchor's conversation and whether chat is on now (and why not). */
  async view(projectId: string, actor: EventActor, anchor: ChatAnchorRef): Promise<ItemChatView> {
    const { label } = await this.resolve(projectId, actor, anchor);
    const status = this.chat
      ? await this.chat.status(projectId, "chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    return { anchor, label, status, chat: await this.store.get(projectId, anchor) };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(
    projectId: string,
    actor: EventActor,
    anchor: ChatAnchorRef,
    message: string,
  ): Promise<void> {
    await this.resolve(projectId, actor, anchor);
    const refused = itemChatRefusal(await this.store.get(projectId, anchor), message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. */
  async turn(
    projectId: string,
    actor: EventActor,
    anchor: ChatAnchorRef,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<ItemChatTurnResult> {
    const { context, version } = await this.resolve(projectId, actor, anchor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const stored = await this.store.get(projectId, anchor);
    const refused = itemChatRefusal(stored, message);
    if (refused) throw new DomainError("not_acceptable", refused);
    const actions = this.actions?.(actor) ?? null;
    const catalog = actions && actions.names().length > 0 ? actions : null;
    const proposals = stored?.proposals ?? [];

    const result = await storedChatTurn<{ input: unknown }, ItemStoredChat | null>({
      chat: this.chat,
      projectId,
      step: "chat",
      stored,
      message,
      system: ITEM_CHAT_SYSTEM,
      hosts: [],
      ...(this.readTools ? { readTools: this.readTools(actor) } : {}),
      messages: itemChatMessages(stored, itemChatContext({ ...context, proposals }), message),
      ...(catalog ? { outputTool: proposeActionsTool(catalog.specs()) } : {}),
      limits: L,
      now: this.now,
      onEvent,
      // Checked in `record`, once the turn's run id is known.
      parse: (input) => ({ output: input == null ? null : { input }, problem: null }),
      record: async (expectedRev, chat, output) => {
        const checked =
          output && catalog
            ? checkChatProposals(output.output.input, catalog.checker(projectId), {
                runId: output.runId,
                anchorVersion: version,
                now: this.now().toISOString(),
                newId: randomUUID,
              })
            : [];
        const added = catalog
          ? await Promise.all(checked.map((p) => withTarget(catalog, projectId, p)))
          : checked;
        const next: ItemStoredChat | null = chat && {
          ...chat,
          proposals: [...proposals, ...added].slice(-L.proposals),
        };
        return { stored: await this.store.put(projectId, anchor, next, expectedRev), value: next };
      },
      silentReply: "(No reply.)",
      droppedReason: "the chat was started over while the reply came in, so it was dropped",
      changedReason: "the chat changed just now: send your message again",
    });
    if (result.kind !== "done" || !result.value) return result.kind === "done" ? FAILED : result;
    return { kind: "done", reply: result.reply, stop: result.stop, chat: result.value };
  }

  /**
   * Andy's Confirm or Dismiss on one proposal (AI-646). Dismiss records it. Confirm is refused,
   * and the proposal marked stale, when the anchor or what the action changes (the ticket its
   * args name, the question it answers) changed since it was proposed; else the proposal is
   * claimed (`confirming`, so a second confirm is refused), its tool's MCP handler runs as Andy,
   * and the outcome is stored on it. A proposal left `confirming` (a crash, or its outcome's write
   * lost) for over `CLAIM_TIMEOUT_MS` is closed as failed by the next Confirm or Dismiss.
   */
  async settle(
    projectId: string,
    actor: EventActor,
    anchor: ChatAnchorRef,
    proposalId: string,
    decision: "confirm" | "dismiss",
  ): Promise<ChatProposalSettled> {
    const { version } = await this.resolve(projectId, actor, anchor);
    const stored = await this.store.get(projectId, anchor);
    const proposal = stored?.proposals.find((p) => p.id === proposalId);
    if (!proposal)
      throw new WorkTrackerError("not_found", `no proposal ${proposalId} in this chat`);
    const at = () => this.now().toISOString();
    if (proposal.status === "confirming" && this.claimExpired(proposal)) {
      return this.patch(projectId, anchor, proposalId, "confirming", {
        status: "failed",
        result: UNRECORDED,
        settledAt: at(),
      });
    }
    if (proposal.status !== "proposed") {
      throw new DomainError("not_acceptable", `this proposal is already ${proposal.status}`);
    }
    if (decision === "dismiss") {
      return this.patch(projectId, anchor, proposalId, "proposed", {
        status: "dismissed",
        settledAt: at(),
      });
    }
    return this.confirm(projectId, actor, anchor, proposal, version);
  }

  /** Confirm: the checks again, stale or not, the claim, the run and its outcome. */
  private async confirm(
    projectId: string,
    actor: EventActor,
    anchor: ChatAnchorRef,
    proposal: ChatProposal,
    version: string | null,
  ): Promise<ChatProposalSettled> {
    const proposalId = proposal.id;
    const at = () => this.now().toISOString();
    const catalog = this.actions?.(actor);
    if (!catalog) throw new DomainError("not_acceptable", "chat actions are off here");
    const refuse = (reason: string) =>
      this.patch(projectId, anchor, proposalId, "proposed", {
        status: "failed",
        result: `Refused: ${reason}`.slice(0, L.result),
        settledAt: at(),
      });
    const checked = catalog.checker(projectId)(proposal.tool, proposal.args);
    if (!checked.ok) return refuse(checked.reason);
    const args = { ...checked.args };
    const target = await catalog.target(projectId, proposal.tool, args);
    if (!target.ok) return refuse(target.reason);
    if (proposal.anchorVersion !== version || (proposal.targetVersion ?? null) !== target.version) {
      await this.patch(projectId, anchor, proposalId, "proposed", {
        status: "stale",
        result: STALE,
        settledAt: at(),
      });
      throw new WorkTrackerError("conflict", STALE);
    }
    // The ticket the action changes must still be as it was proposed when the tool writes.
    if (target.ticketVersion && catalog.takesIfUpdatedAt(proposal.tool)) {
      args.ifUpdatedAt = target.ticketVersion;
    }
    await this.patch(projectId, anchor, proposalId, "proposed", {
      status: "confirming",
      claimedAt: at(),
    });
    let outcome: { ok: boolean; text: string };
    try {
      outcome = await catalog.run(proposal.tool, args);
    } catch {
      outcome = { ok: false, text: "internal error" };
    }
    return this.recordOutcome(projectId, anchor, proposal, {
      status: outcome.ok ? "done" : "failed",
      result: outcome.text.slice(0, L.result),
      settledAt: at(),
    });
  }

  /**
   * The action already ran: retry the write past a few `rev` races, and when it still can't land,
   * return the real outcome anyway (the claim stays until `CLAIM_TIMEOUT_MS`), never "try again".
   */
  private async recordOutcome(
    projectId: string,
    anchor: ChatAnchorRef,
    proposal: ChatProposal,
    change: Partial<ChatProposal>,
  ): Promise<ChatProposalSettled> {
    for (let i = 0; i < 3; i++) {
      try {
        return await this.patch(projectId, anchor, proposal.id, "confirming", change);
      } catch (err) {
        if (!(err instanceof DomainError && err.code === "run_limit")) break;
      }
    }
    return { proposal: { ...proposal, ...change }, chat: await this.store.get(projectId, anchor) };
  }

  private claimExpired(proposal: ChatProposal): boolean {
    const claimed = proposal.claimedAt ? Date.parse(proposal.claimedAt) : Number.NaN;
    // A claim with no time (stored before `claimedAt`) counts as expired.
    return !(this.now().getTime() - claimed <= CLAIM_TIMEOUT_MS);
  }

  /**
   * Changes one proposal while it has status `from`, through the conversation's `rev` (a turn or
   * another confirm landing meanwhile is read again, twice at most). A conversation started over
   * meanwhile keeps nothing: the changed proposal comes back with `chat` null.
   */
  private async patch(
    projectId: string,
    anchor: ChatAnchorRef,
    proposalId: string,
    from: ChatProposal["status"],
    change: Partial<ChatProposal>,
  ): Promise<ChatProposalSettled> {
    for (let i = 0; i < 3; i++) {
      const stored = await this.store.get(projectId, anchor);
      const proposal = stored?.proposals.find((p) => p.id === proposalId);
      if (!stored || !proposal) {
        throw new WorkTrackerError("not_found", `no proposal ${proposalId} in this chat`);
      }
      if (proposal.status !== from) {
        throw new DomainError("not_acceptable", `this proposal is already ${proposal.status}`);
      }
      const settled = { ...proposal, ...change };
      const chat: ItemStoredChat = {
        ...stored,
        proposals: stored.proposals.map((p) => (p.id === proposalId ? settled : p)),
        rev: randomUUID(),
      };
      if (await this.store.put(projectId, anchor, chat, stored.rev)) {
        return { proposal: settled, chat };
      }
    }
    throw new DomainError("run_limit", "the chat changed just now: try again");
  }

  /** Start over: the anchor's conversation goes. */
  async clear(projectId: string, actor: EventActor, anchor: ChatAnchorRef): Promise<void> {
    await this.resolve(projectId, actor, anchor);
    // A turn that lands meanwhile changes `rev`; read again and retry once.
    for (let i = 0; i < 2; i++) {
      const stored = await this.store.get(projectId, anchor);
      if (!stored || (await this.store.put(projectId, anchor, null, stored.rev))) return;
    }
    throw new DomainError("run_limit", "the chat changed just now: start over again");
  }

  /** The owner check, then the anchor read from the project: its label and context. */
  private async resolve(
    projectId: string,
    actor: EventActor,
    ref: ChatAnchorRef,
  ): Promise<Resolved> {
    requireCan(actor, "chat", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const anchor = chatAnchorOf(ref);
    const missing = () =>
      new WorkTrackerError("not_found", `no ${anchor.kind} ${ref} in ${project.key}`);
    switch (anchor.kind) {
      case "project":
        return { label: `${project.key}: ${project.name}`, context: { project }, version: null };
      case "ticket": {
        const ticket = await this.tracker.getTicketByKey(projectId, anchor.key);
        if (!ticket) throw missing();
        const [events, pr, runs] = await Promise.all([
          this.tracker.listEvents(projectId, ticket.id),
          this.tracker.getLatestPullRequest(projectId, ticket.id),
          this.runs.listForTicket(projectId, ticket.id),
        ]);
        const run = runs.find((r) => !(CHAT_STEPS as readonly string[]).includes(r.step)) ?? null;
        return {
          label: `${ticket.key}: ${ticket.title}`,
          context: { project, ticket, events, pr, run },
          version: ticket.updatedAt,
        };
      }
      case "run": {
        const run = await this.runs.get(anchor.runId);
        if (!run || run.projectId !== projectId) throw missing();
        const ticket = run.ticketId ? await this.tracker.getTicket(projectId, run.ticketId) : null;
        const pr = ticket ? await this.tracker.getLatestPullRequest(projectId, ticket.id) : null;
        return {
          label: ticket ? `${run.step} task on ${ticket.key}` : `${run.step} task`,
          context: { project, ticket, pr, run },
          version: runVersion(run),
        };
      }
      case "milestone": {
        const milestone = await this.milestones?.get(projectId, anchor.milestoneId);
        if (!milestone) throw missing();
        return {
          label: `Milestone: ${milestone.name}`,
          context: { project, milestone },
          version: milestone.updatedAt,
        };
      }
    }
  }
}

/** A run anchor's version: its status and end, so a run that moved on makes proposals stale. */
const runVersion = (run: { status: string; endedAt: string | null }) =>
  `${run.status}:${run.endedAt ?? ""}`;

/** A checked proposal with what it acts on read now: dropped when that is outside the project. */
async function withTarget(
  catalog: ChatActionCatalog,
  projectId: string,
  p: ChatProposal,
): Promise<ChatProposal> {
  if (p.status !== "proposed") return p;
  const target = await catalog.target(projectId, p.tool, p.args);
  if (target.ok) return { ...p, targetVersion: target.version };
  return {
    ...p,
    status: "dropped",
    result: `Dropped: ${target.reason}`.slice(0, L.result),
    settledAt: p.proposedAt,
  };
}
