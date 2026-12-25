import {
  AGENT_CONFIG_ENTITY,
  ConfigProposalDiff,
  PLATFORM_FEEDBACK_LIMITS,
  type ConfigChange,
  type ConfigChangeScope,
  type ConfigChangeStore,
  type ConfigDecisionResult,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { isOwner, requireCan } from "./permissions";
import {
  classifyScope,
  feedbackDay,
  lessonsElsewhere,
  platformFeedbackTicket,
  type ScopeVerdict,
} from "./platform-feedback";
import type { TicketService } from "./tickets";

/**
 * Platform feedback (AI-567, ADR-0214): where platform-scoped proposals are filed. Null: every
 * proposal stays `project` and the scope switch is refused.
 */
export interface PlatformFeedbackOptions {
  /** The platform project (andy-intelligence's own, `ai`): its proposals are never rerouted. */
  projectId: string;
  tickets: Pick<TicketService, "create">;
  /** Comments on a reopened change's ticket. */
  comments: Pick<WorkTracker, "addComment">;
  /** The web UI's origin, for links in the ticket. */
  appUrl: string;
}

/** Tries to link a filed ticket to its change before giving up (AI-567). */
export const ATTACH_TRIES = 3;

/**
 * A routed change with no ticket can't be kept this soon: its filing may still be in flight.
 * Filing runs inside one API request, which Cloud Run ends at 240s (infra/control-plane), so
 * after 5 minutes it has finished or stopped and a Keep can't race it.
 */
export const KEEP_GUARD_MS = 5 * 60 * 1000;

function log(message: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({ severity: "INFO", message, component: "platform-feedback", ...fields }),
  );
}

/**
 * The stateful side of platform feedback (AI-567, ADR-0214), used by `ConfigProposals`: files a
 * platform-scoped proposal as a ticket in the platform project (an automatic filing takes one of
 * the project's daily slots, AI-1213; Andy's own never does), and switches a proposal's scope for
 * Andy. The pure rules live in `platform-feedback.ts`.
 */
export class PlatformFeedback {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "listProjects">,
    private readonly changes: ConfigChangeStore,
    private readonly platform: PlatformFeedbackOptions,
    private readonly now: () => Date,
  ) {}

  /** The scope of a new proposal (`classifyScope`). */
  classify(
    projectId: string,
    diff: ConfigProposalDiff,
    elsewhere: ReadonlyMap<string, readonly string[]>,
  ): ScopeVerdict {
    return classifyScope({ projectId, diff }, this.platform.projectId, elsewhere);
  }

  /**
   * Andy's switch of a change's scope from its Inbox card (AI-567). Pending → `platform` files
   * its platform-feedback ticket now (Andy's own action: not capped). Pending → `project` keeps
   * it pending for Accept (an AGENTS.md PR). Routed → `project` reopens it as pending and comments
   * on its ticket. Refused when the scope is locked, for a decided change, or without platform
   * feedback configured.
   */
  async setScope(id: string, scope: ConfigChangeScope, actor: EventActor): Promise<ConfigChange> {
    const change = await this.changes.get(id);
    if (!change) throw new DomainError("invalid_reference", `config change ${id} not found`);
    requireCan(actor, "change_project_settings", change.projectId);
    // Filing into the platform project is owner-only on its own: project members (AI-18) with
    // settings rights on a managed project must not file into project AI.
    if (!isOwner(actor)) {
      throw new DomainError("forbidden", "only the owner can switch a proposal's scope");
    }
    const platform = this.platform;
    if (change.scopeLocked) {
      throw new DomainError(
        "not_acceptable",
        `config change ${id}'s scope is fixed: ${change.scopeReason ?? "locked"}`,
      );
    }
    if (change.status === "routed") {
      if (scope === "platform") return change;
      this.refuseKeepWhileFiling(change);
      const reopened = await this.changes.unroute(id, "Andy kept it in this project.");
      await this.commentKept(reopened, actor);
      log("platform feedback kept in project", { id, projectId: change.projectId, actor });
      return reopened;
    }
    if (change.status !== "pending") {
      throw new DomainError("not_acceptable", `config change ${id} is ${change.status}`);
    }
    if (change.projectId === platform.projectId) {
      throw new DomainError("not_acceptable", "the platform project's own rules stay its own");
    }
    if (scope === "project") {
      return change.scope === "project"
        ? change
        : this.changes.setScope(id, "project", "Andy kept it in this project.");
    }
    const sent =
      change.scope === "platform"
        ? change
        : await this.changes.setScope(id, "platform", "Andy sent it to the platform.");
    return this.fileAndRoute(sent, actor);
  }

  /**
   * AI-1213: a filing by anyone but the owner (`system`, Autopilot, an agent) takes one of the
   * project's daily automatic slots; past the cap it throws and the change goes back to pending
   * as platform, for a later day or Andy's Accept. The owner's own filings skip the count.
   */
  private async takeSlot(projectId: string, actor: EventActor): Promise<void> {
    if (isOwner(actor)) return;
    const cap = PLATFORM_FEEDBACK_LIMITS.automaticPerDay;
    if (!(await this.changes.takePlatformFeedbackSlot(projectId, feedbackDay(this.now()), cap))) {
      throw new DomainError(
        "not_acceptable",
        `${cap} automatic platform feedback tickets already filed today for this project`,
      );
    }
  }

  /** Refuses Keep on a routed change with no ticket in its first `KEEP_GUARD_MS` (AI-601). */
  private refuseKeepWhileFiling(change: ConfigChange): void {
    if (change.platformTicket || !change.decidedAt) return;
    if (this.now().getTime() - Date.parse(change.decidedAt) >= KEEP_GUARD_MS) return;
    throw new DomainError(
      "not_acceptable",
      `config change ${change.id} is still being filed; try again in a few minutes`,
    );
  }

  /** Accept on platform-scoped changes (AI-567): each is filed as its own ticket. */
  async routeMany(
    changes: readonly ConfigChange[],
    actor: EventActor,
  ): Promise<ConfigDecisionResult> {
    const routed: ConfigChange[] = [];
    const failed: string[] = [];
    // Each on its own, as the PR path does: a failure stays pending and is reported in `failed`,
    // so a retry covers only those. All failing is an error.
    for (const change of changes) {
      try {
        routed.push(await this.fileAndRoute(change, actor));
      } catch (err) {
        if (changes.length === 1) throw err;
        failed.push(change.id);
        log("platform feedback not filed", { id: change.id, error: String(err) });
      }
    }
    if (routed.length === 0) {
      throw new DomainError("not_acceptable", `no platform feedback filed: ${failed.join(", ")}`);
    }
    return { changes: routed, pullRequest: null, failed };
  }

  /** Files the change's platform-feedback ticket, then marks it routed with the ticket. */
  private async fileAndRoute(change: ConfigChange, actor: EventActor): Promise<ConfigChange> {
    const platform = this.platform;
    const diff = ConfigProposalDiff.safeParse(change.diff);
    if (change.entity !== AGENT_CONFIG_ENTITY || !diff.success) {
      throw new DomainError("invalid_field", `config change ${change.id} proposes no file text`);
    }
    const project = change.projectId ? await this.tracker.getProject(change.projectId) : null;
    if (!project) throw new DomainError("invalid_reference", "the change's project is gone");
    // Claim first (pending → routed, atomic): a second caller gets `conflict` and files nothing.
    await this.changes.route(change.id, actor, this.now().toISOString());
    let ticket;
    try {
      await this.takeSlot(project.id, actor);
      ticket = await platform.tickets.create(
        platform.projectId,
        platformFeedbackTicket(project, change, diff.data, platform.appUrl),
        actor,
      );
    } catch (err) {
      // No ticket: back to pending as platform, so Accept can retry.
      await this.changes
        .unroute(change.id, change.scopeReason ?? "Filing failed; accept to retry.", "platform")
        .catch((e: unknown) =>
          log("platform feedback claim not released", { id: change.id, error: String(e) }),
        );
      throw err;
    }
    const routed = await this.attach(change, { id: ticket.id, key: ticket.key }, actor);
    log("platform feedback filed", {
      id: change.id,
      projectId: project.id,
      ticket: ticket.key,
      actor,
    });
    return routed;
  }

  /**
   * Links the filed ticket to its claimed change, trying `ATTACH_TRIES` times. If every try fails
   * the ticket exists and the change stays routed (so nothing files it twice): the ticket gets a
   * comment naming the change, the error is logged, and the change comes back with the ticket set
   * in memory only. Andy can reopen it from "Sent to the platform" (Keep in <KEY>).
   */
  private async attach(
    change: ConfigChange,
    ticket: NonNullable<ConfigChange["platformTicket"]>,
    actor: EventActor,
  ): Promise<ConfigChange> {
    let last: unknown;
    for (let i = 0; i < ATTACH_TRIES; i++) {
      try {
        return await this.changes.attachTicket(change.id, ticket);
      } catch (err) {
        last = err;
      }
    }
    console.error(
      JSON.stringify({
        severity: "ERROR",
        message: "platform feedback ticket filed but not linked to its change",
        component: "platform-feedback",
        id: change.id,
        ticket: ticket.key,
        error: String(last),
      }),
    );
    await this.platform.comments
      .addComment(
        this.platform.projectId,
        ticket.id,
        `Filed for config change ${change.id}, but linking it back failed; the Inbox lists the change under Sent to the platform without this ticket.`,
        actor,
      )
      .catch(() => undefined);
    return { ...change, status: "routed", scope: "platform", platformTicket: ticket };
  }

  /** A comment on a reopened change's ticket that Andy kept it in its project. Never throws. */
  private async commentKept(change: ConfigChange, actor: EventActor): Promise<void> {
    const platform = this.platform;
    const ticket = change.platformTicket;
    if (!ticket) return;
    const project = change.projectId ? await this.tracker.getProject(change.projectId) : null;
    const key = project?.key ?? change.projectId ?? "its project";
    try {
      await platform.comments.addComment(
        platform.projectId,
        ticket.id,
        `Andy kept this in ${key} as its own rule (Inbox, AI-567). Cancel this ticket unless the lesson still applies platform-wide.`,
        actor,
      );
    } catch (err) {
      log("platform feedback comment failed", { id: change.id, error: String(err) });
    }
  }

  /** Other projects' pending lessons, by source and kind, with their project keys. */
  async lessonsElsewhere(projectId: string): Promise<Map<string, string[]>> {
    const [pending, projects] = await Promise.all([
      this.changes.listPending(),
      this.tracker.listProjects(),
    ]);
    const keys = new Map(projects.map((p) => [p.id, p.key]));
    return lessonsElsewhere(pending, projectId, keys, (c) => {
      const diff = ConfigProposalDiff.safeParse(c.diff);
      return c.entity === AGENT_CONFIG_ENTITY && diff.success ? diff.data : null;
    });
  }
}
