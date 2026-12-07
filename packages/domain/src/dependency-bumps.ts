import {
  DEPENDENCY_BUMPS_MAX,
  type DependencyAlertGroup,
  type DependencyAlerts,
  type DependencyBump,
  type DependencyBumpLedger,
  type DependencyBumpState,
  type DependencyBumpView,
  type EventActor,
  type NewTicket,
  type Project,
  type Ticket,
  type WorkTracker,
  notFound,
} from "@andy/contracts";
import type { DependencyAlertsReader } from "./dependency-alerts";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Security bumps (AI-518, ADR-0201): each alert group with a fix version gets one bump ticket in
 * its project's Up next, so refine and the build agent take it from there. Automatic by default
 * (`Project.autoBump`); Start bump (web and MCP `start_bump`) is the manual trigger. Rules:
 * - one open bump per group: while its ticket isn't Done, Cancelled or archived, none starts;
 * - automatic: at most once per group and fix version (a bump, automatic or by hand, that was
 *   done or cancelled and left the alerts open waits for Andy), and at most `AUTO_BUMP_DAILY_CAP` per project per
 *   rolling 24 hours (ADR-0191: automatic spend needs a cap); by hand: neither limit;
 * - the ticket names only the package, versions, repo and alert numbers: advisory text is the
 *   host's, untrusted, and never reaches the agent's ticket.
 * The check runs on every alerts read the views cache misses (Needs-you, the header count, MCP
 * `list_needs_me`) and after the project's default branch moves.
 */

/** Automatic bump tickets per project per rolling 24 hours (ADR-0191, ADR-0028). */
export const AUTO_BUMP_DAILY_CAP = 3;
const DAY_MS = 24 * 60 * 60_000;
/** A reservation whose ticket never got written stops counting as open after this. */
export const BUMP_RESERVATION_MS = 10 * 60_000;
/** One project's bump views (and its auto-start check) are reused this long per instance. */
export const BUMP_VIEW_TTL_MS = 60_000;

type Annotation = Pick<DependencyAlertGroup, "bump" | "bumpNote" | "canStartBump">;

const NO_BUMP: Annotation = { bump: null, bumpNote: null, canStartBump: false };

/** The bump ticket for one group: a chore, ready to refine, with nothing from the advisory. */
export function bumpTicket(
  g: DependencyAlertGroup,
  fixVersion: string,
  multiRepo: boolean,
): NewTicket {
  const where = multiRepo ? ` in ${g.repo}` : "";
  if (g.source === "image-scan") return imageBumpTicket(g, fixVersion, where);
  const alerts = g.numbers.map((n) => `#${n}`).join(", ");
  return {
    type: "chore",
    title: `Bump ${g.packageName} to ${fixVersion}${where} (security)`,
    body: [
      `Security bump started from Needs-you (AI-518). ${g.repo} has ${g.count} open high or critical Dependabot alert(s) on ${g.packageName} (${g.ecosystem}): ${alerts}. Version ${fixVersion} or later fixes ${g.fixesAll ? "all of them" : "the ones with a fix"}.`,
      `Alerts: ${g.url}`,
      "Bump it to the fixed version or later with the least change: the direct dependency, or a package-manager override or replace when it is only transitive. If Dependabot already opened a security update PR for it, say so on the ticket and change nothing.",
    ].join("\n\n"),
    acceptanceCriteria: [
      `${g.packageName} resolves to ${fixVersion} or later in every manifest and lockfile of ${g.repo}`,
      "The project's checks pass with the bump",
      "No other dependency changes beyond what the bump needs",
    ],
    size: "S",
    sizeReason: "One dependency bump and its lockfile; the alerts name the fixed version.",
  };
}

/**
 * AI-618: a bump for main's image scan findings. The ticket names the package, versions, repo,
 * package type and the scan run, nothing from the advisory (R-AI-518).
 */
function imageBumpTicket(g: DependencyAlertGroup, fixVersion: string, where: string): NewTicket {
  return {
    type: "chore",
    title: `Bump ${g.packageName} to ${fixVersion}${where} (image security)`,
    body: [
      `Security bump started from Needs-you (AI-518, AI-618). The default branch's container image scan in ${g.repo} reports ${g.count} fixable high or critical finding(s) on ${g.packageName} (${g.ecosystem}). Version ${fixVersion} or later fixes ${g.fixesAll ? "all of them" : "the ones with a fix"}.`,
      `Scan run: ${g.url}`,
      "Fix it in the image with the least change: a patched base image tag or digest, or the OS package upgrade in the Dockerfile for an OS package; the dependency or the tool the Dockerfile installs for anything else. Run the image scan on the PR (the `scans` check) to confirm it's gone.",
    ].join("\n\n"),
    acceptanceCriteria: [
      `The image built from ${g.repo}'s Dockerfile has ${g.packageName} at ${fixVersion} or later`,
      "The project's checks pass with the bump",
      "No other change beyond what the bump needs",
    ],
    size: "S",
    sizeReason: "One package in the image; the scan names the fixed version.",
  };
}

/**
 * Package names and versions come from the code host: untrusted text that reaches the build
 * agent through the ticket. Only plain names and versions pass (R-AI-518).
 */
const SAFE_PACKAGE = /^[A-Za-z0-9@._/+:~-]{1,200}$/;
const SAFE_VERSION = /^[A-Za-z0-9.+~-]{1,64}$/;
const SAFE_REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** Why a group's names can't go in a ticket; null when they can. */
export function unsafeField(g: DependencyAlertGroup, fixVersion: string): string | null {
  if (!SAFE_PACKAGE.test(g.packageName) || !SAFE_PACKAGE.test(g.ecosystem)) {
    return "The package name isn't a plain name";
  }
  if (!SAFE_VERSION.test(fixVersion)) return "The fixed version isn't a plain version";
  if (!SAFE_REPO.test(g.repo)) return "The repo name isn't a plain owner/name";
  return null;
}

const isOpen = (t: Pick<Ticket, "stage" | "archived">) =>
  !t.archived && t.stage !== "done" && t.stage !== "cancelled";

/** The group's latest record: the newest one for its id. */
const latestFor = (state: DependencyBumpState | null, groupId: string) =>
  state?.bumps.findLast((b) => b.groupId === groupId) ?? null;

export class DependencyBumps {
  private readonly views = new Map<
    string,
    { at: number; key: string; by: Map<string, Annotation> }
  >();

  constructor(
    private readonly reader: Pick<DependencyAlertsReader, "read">,
    private readonly tracker: Pick<WorkTracker, "getProject" | "getTicket">,
    private readonly tickets: Pick<TicketService, "create">,
    private readonly ledger: DependencyBumpLedger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * The alerts with each group's bump; first starts the automatic bumps that are due. Never
   * throws for a bump: a failure logs and leaves the group as it was.
   */
  async read(projectId?: string): Promise<DependencyAlerts> {
    const alerts = await this.reader.read(projectId);
    const byProject = new Map<string, DependencyAlertGroup[]>();
    for (const g of alerts.groups)
      byProject.set(g.projectId, [...(byProject.get(g.projectId) ?? []), g]);
    const annotated = new Map<string, Annotation>();
    await Promise.all(
      [...byProject].map(async ([id, groups]) => {
        try {
          for (const [gid, a] of await this.viewsFor(id, groups)) annotated.set(gid, a);
        } catch (err) {
          log("WARNING", "dependency bumps check failed", { projectId: id, error: String(err) });
        }
      }),
    );
    return {
      ...alerts,
      groups: alerts.groups.map((g) => ({ ...g, ...(annotated.get(g.id) ?? NO_BUMP) })),
    };
  }

  /** Starts a bump by hand (Start bump): needs a fix version and no open bump; no cap applies. */
  async start(projectId: string, groupId: string, actor: EventActor): Promise<DependencyBumpView> {
    requireCan(actor, "start_bump", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const { groups } = await this.reader.read(projectId);
    const group = groups.find((g) => g.id === groupId);
    if (!group) throw notFound("security alert group", groupId);
    if (!group.fixVersion) {
      throw new DomainError("invalid_field", `no fixed version of ${group.packageName} yet`, [
        "replace the package, or dismiss the alerts on GitHub with a reason",
      ]);
    }
    const unsafe = unsafeField(group, group.fixVersion);
    if (unsafe) throw new DomainError("invalid_field", unsafe);
    const state = await this.ledger.get(projectId);
    const record = latestFor(state, groupId);
    if (record && !record.ticketId && this.reserved(record)) {
      throw new DomainError("invalid_transition", `a bump of ${group.packageName} is starting`);
    }
    const latest = await this.viewOf(projectId, record);
    if (latest?.open) {
      throw new DomainError(
        "invalid_transition",
        `${latest.ticketKey} already bumps ${group.packageName}`,
      );
    }
    const view = await this.create(project, group, group.fixVersion, "manual", actor, state);
    if (!view) {
      throw new DomainError("invalid_transition", `a bump of ${group.packageName} just started`);
    }
    this.views.delete(projectId);
    return view;
  }

  /** One project's annotations, cached per instance; a miss runs the auto-start check. */
  private async viewsFor(
    projectId: string,
    groups: DependencyAlertGroup[],
  ): Promise<Map<string, Annotation>> {
    const project = await this.tracker.getProject(projectId);
    const by = new Map<string, Annotation>();
    if (!project) return by;
    // The switch is in the key, so turning auto-bump on or off shows at once.
    const key = `${project.autoBump}|${groups.map((g) => `${g.id}@${g.fixVersion ?? ""}`).join("|")}`;
    const at = this.now().getTime();
    const hit = this.views.get(projectId);
    if (hit && hit.key === key && at - hit.at < BUMP_VIEW_TTL_MS) return hit.by;
    let state = await this.ledger.get(projectId);
    for (const g of groups) {
      const a = await this.annotate(project, g, state);
      if (a.started) state = await this.ledger.get(projectId);
      by.set(g.id, a.annotation);
    }
    this.views.set(projectId, { at, key, by });
    return by;
  }

  /** One group's bump and note; starts its automatic bump when due. */
  private async annotate(
    project: Project,
    g: DependencyAlertGroup,
    state: DependencyBumpState | null,
  ): Promise<{ annotation: Annotation; started: boolean }> {
    const latest = latestFor(state, g.id);
    const bump = await this.viewOf(project.id, latest);
    const done = (bumpNote: string | null, canStartBump: boolean) => ({
      annotation: { bump, bumpNote, canStartBump },
      started: false,
    });
    if (bump?.open || (latest && !latest.ticketId && this.reserved(latest)))
      return done(null, false);
    const fix = g.fixVersion;
    if (!fix)
      return done("No fixed version is published yet, so there is no bump to start.", false);
    const unsafe = unsafeField(g, fix);
    if (unsafe) return done(`${unsafe}, so no bump starts on its own or by hand.`, false);
    if (!project.autoBump) {
      return done("Auto-bump is off for this project: Start bump starts one by hand.", true);
    }
    const tried = state?.bumps.findLast((b) => b.groupId === g.id && b.fixVersion === fix);
    if (tried) {
      const what =
        bump && bump.fixVersion === fix
          ? `${bump.ticketKey} (${bump.stage ?? "gone"})`
          : "an earlier bump";
      return done(
        `${what} already bumped to ${fix} and the alerts are still open: Start bump tries again by hand.`,
        true,
      );
    }
    const used = this.autoToday(state);
    if (used >= AUTO_BUMP_DAILY_CAP) return done(this.capNote(), true);
    let view: DependencyBumpView | null;
    try {
      view = await this.create(project, g, fix, "auto", "system", state);
    } catch (err) {
      // Cached with the rest, so a lasting failure is retried once a minute, not on every read.
      log("WARNING", "security bump not started", {
        group: g.id,
        error: String(err).slice(0, 300),
      });
      return done("Starting its bump failed; it is tried again within a minute.", true);
    }
    if (!view) return done(this.capNote(), true);
    return { annotation: { bump: view, bumpNote: null, canStartBump: false }, started: true };
  }

  private reserved(b: DependencyBump): boolean {
    return this.now().getTime() - Date.parse(b.at) < BUMP_RESERVATION_MS;
  }

  private autoToday(state: DependencyBumpState | null): number {
    const since = this.now().getTime() - DAY_MS;
    return (state?.bumps ?? []).filter((b) => b.startedBy === "auto" && Date.parse(b.at) > since)
      .length;
  }

  private capNote(): string {
    return `This project's cap of ${AUTO_BUMP_DAILY_CAP} automatic bumps in 24 hours is reached: Start bump starts one by hand, or it starts on its own once the oldest is a day old.`;
  }

  /** The record's ticket as a view; null without a written ticket. */
  private async viewOf(
    projectId: string,
    b: DependencyBump | null,
  ): Promise<DependencyBumpView | null> {
    if (!b?.ticketId || !b.ticketKey) return null;
    const t = await this.tracker.getTicket(projectId, b.ticketId);
    return {
      ticketKey: b.ticketKey,
      stage: t?.stage ?? null,
      open: t ? isOpen(t) : false,
      fixVersion: b.fixVersion,
      startedBy: b.startedBy,
      at: b.at,
    };
  }

  /**
   * Reserves the group in the ledger (refused if someone else got there first, or an automatic
   * one would pass the cap), creates the ticket in Up next, then records it. Null when refused.
   */
  private async create(
    project: Project,
    g: DependencyAlertGroup,
    fixVersion: string,
    startedBy: DependencyBump["startedBy"],
    actor: EventActor,
    judged: DependencyBumpState | null,
  ): Promise<DependencyBumpView | null> {
    const at = this.now().toISOString();
    const seen = latestFor(judged, g.id)?.at ?? null;
    const reserved = await this.ledger.update(project.id, (state) => {
      const bumps = state?.bumps ?? [];
      const raced = (latestFor(state, g.id)?.at ?? null) !== seen;
      const capped = startedBy === "auto" && this.autoToday(state) >= AUTO_BUMP_DAILY_CAP;
      if (raced || capped) return { state: { bumps }, result: false };
      const mine: DependencyBump = {
        groupId: g.id,
        fixVersion,
        ticketId: null,
        ticketKey: null,
        startedBy,
        at,
      };
      return { state: { bumps: [...bumps, mine].slice(-DEPENDENCY_BUMPS_MAX) }, result: true };
    });
    if (!reserved) return null;
    const mine = (b: DependencyBump) => b.groupId === g.id && b.at === at && b.ticketId === null;
    let ticket: Ticket;
    try {
      ticket = await this.tickets.create(
        project.id,
        bumpTicket(g, fixVersion, project.repos.length > 1),
        actor,
        { upNext: true },
      );
    } catch (err) {
      await this.ledger.update(project.id, (state) => ({
        state: { bumps: (state?.bumps ?? []).filter((b) => !mine(b)) },
        result: null,
      }));
      throw err;
    }
    await this.ledger.update(project.id, (state) => ({
      state: {
        bumps: (state?.bumps ?? []).map((b) =>
          mine(b) ? { ...b, ticketId: ticket.id, ticketKey: ticket.key } : b,
        ),
      },
      result: null,
    }));
    log("INFO", "security bump started", {
      projectId: project.id,
      group: g.id,
      fixVersion,
      ticket: ticket.key,
      startedBy,
    });
    return {
      ticketKey: ticket.key,
      stage: ticket.stage,
      open: true,
      fixVersion,
      startedBy,
      at,
    };
  }
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "dependency-bumps", ...fields }));
}
