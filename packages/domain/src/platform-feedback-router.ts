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
import { requireCan } from "./permissions";
import {
  classifyScope,
  lessonsElsewhere,
  platformFeedbackTicket,
  utcDay,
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
  /** Automatic tickets per managed project per UTC day (ADR-0191); Andy's own aren't capped. */
  dailyCap?: number;
}

/** Tries to link a filed ticket to its change before giving up (AI-567). */
export const ATTACH_TRIES = 3;

function log(message: string, fields: Record<string, unknown>) {
  console.log(
    JSON.stringify({ severity: "INFO", message, component: "platform-feedback", ...fields }),
  );
}

/**
 * The stateful side of platform feedback (AI-567, ADR-0214), used by `ConfigProposals`: files a
 * platform-scoped proposal as a ticket in the platform project, takes the daily cap's slots,
 * and switches a proposal's scope for Andy. The pure rules live in `platform-feedback.ts`.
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
    const platform = this.platform;
    if (change.scopeLocked) {
      throw new DomainError(
        "not_acceptable",
        `config change ${id}'s scope is fixed: ${change.scopeReason ?? "locked"}`,
      );
    }
    if (change.status === "routed") {
      if (scope === "platform") return change;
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

  /**
   * The automatic route of a new platform-scoped proposal: takes one of the project's daily
   * slots, then files it. At the cap, or on any failure, it stays pending (Accept files it).
   * Never throws: the sweep goes on.
   */
  async autoRoute(change: ConfigChange): Promise<boolean> {
    const platform = this.platform;
    if (change.projectId === null) return false;
    try {
      const cap = platform.dailyCap ?? PLATFORM_FEEDBACK_LIMITS.dailyPerProject;
      const day = utcDay(this.now());
      if (!(await this.changes.takeFeedbackSlot(change.projectId, day, cap))) {
        log("platform feedback held by the daily cap", { id: change.id, day, cap });
        return false;
      }
      await this.fileAndRoute(change, "system");
      return true;
    } catch (err) {
      log("platform feedback not filed", { id: change.id, error: String(err) });
      return false;
    }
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
