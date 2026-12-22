import {
  type BaselineConfigStore,
  CATCH_UPS_MAX,
  type CatchUpEntry,
  type CatchUpFileCheck,
  type CatchUpLedger,
  type CatchUpManifest,
  type CatchUpRecord,
  type CatchUpState,
  type CatchUpView,
  type EventActor,
  type NewTicket,
  type Project,
  type Ticket,
  type WorkTracker,
  notFound,
} from "@andy/contracts";
import { ALREADY_PRESENT_PREFIX } from "./already-present";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Catch-up tickets (AI-522, ADR-0204). A platform change that existing managed repos must adapt
 * to by hand declares an entry in the source's `platform/baseline/catch-up.json` (a kept path,
 * so Andy merges every entry). For each managed project (one with a repo other than the source)
 * each entry that applies and isn't already done gets one ticket in Up next, so refine and the
 * build agent take it from there. Automatic by default (`Project.autoCatchUp`); Start manual update
 * (web and MCP `start_catch_up`) is the manual trigger. Rules:
 * - applies: any `appliesIf` check holds in any of the project's repos (none listed: always);
 *   done: any `doneIf` check holds (a new project's starter already has it), so no ticket;
 * - automatic: once per project and entry, ever, and at most `AUTO_CATCH_UP_DAILY_CAP` per
 *   project per rolling 24 hours (ADR-0191: automatic spend needs a cap); by hand: while no
 *   ticket for it is open, with no cap;
 * - the ticket carries the entry's own text (reviewed and merged by Andy) and the repo names.
 * - skipped (AI-587): an entry the project's platform files configuration skips (`catchUpSkips`, with
 *   Andy's reason) never gets a ticket, automatic or by hand; an already open one stays.
 * The check runs after the source's default branch moves (every managed project, bounded) and on
 * each Baseline read (web settings page, MCP `baseline_status`) that misses a 60 s cache.
 */

/** Automatic catch-up tickets per project per rolling 24 hours (ADR-0191, ADR-0028). */
export const AUTO_CATCH_UP_DAILY_CAP = 3;
/** Managed projects one sweep checks, in list order (ADR-0028). */
export const CATCH_UP_SWEEP_MAX = 20;
/** Repos per project whose files are checked, as the Baseline page (`MAX_DRIFT_REPOS`). */
export const CATCH_UP_REPOS_MAX = 5;
const DAY_MS = 24 * 60 * 60_000;
/** A reservation whose ticket never got written stops counting as open after this. */
export const CATCH_UP_RESERVATION_MS = 10 * 60_000;
/** One project's views (and its auto-start check) are reused this long per instance. */
export const CATCH_UP_VIEW_TTL_MS = 60_000;

/** Where the entries and the repos' files are read (the code host, in the API). */
export interface CatchUpSource {
  /** The manifest at the source's default branch; null when the source has none. */
  manifest(): Promise<CatchUpManifest | null>;
  /** Whether the check holds on the repo's default branch: the path exists (and contains the text). */
  holds(repo: string, check: CatchUpFileCheck): Promise<boolean>;
  /** Drops what was read from the repo, so the next check reads it afresh (its main moved). */
  forget?(repo: string): void;
}

/** The catch-up ticket for one project: a chore with the entry's own text. */
export function catchUpTicket(entry: CatchUpEntry, repos: string[]): NewTicket {
  return {
    type: "chore",
    title: `Manual update: ${entry.title}`,
    body: [
      `Platform manual update \`${entry.id}\` from ${entry.source} (AI-522). The platform changed in a way the platform files update PR can't copy, so ${repos.join(", ")} must adapt by hand.`,
      entry.body,
      `Change only what this manual update needs. If the repo already does it, change nothing and start the build's summary with "${ALREADY_PRESENT_PREFIX}" and the evidence: the ticket then closes as Done.`,
    ].join("\n\n"),
    acceptanceCriteria: entry.acceptanceCriteria,
  };
}

const isOpen = (t: Pick<Ticket, "stage" | "archived">) =>
  !t.archived && t.stage !== "done" && t.stage !== "cancelled";

const latestFor = (state: CatchUpState | null, entryId: string) =>
  state?.records.findLast((r) => r.entryId === entryId) ?? null;

type Fit = "applies" | "done" | "not_applicable" | "unknown";

export class CatchUps {
  private readonly views = new Map<string, { at: number; key: string; list: CatchUpView[] }>();

  constructor(
    private readonly source: CatchUpSource,
    private readonly tracker: Pick<WorkTracker, "getProject" | "getTicket" | "listProjects">,
    private readonly tickets: Pick<TicketService, "create">,
    private readonly ledger: CatchUpLedger,
    /** The platform source repo (`owner/name`): a project with only it is not managed. */
    private readonly sourceRepo: string,
    private readonly now: () => Date = () => new Date(),
    /** The projects' platform files configuration (AI-582): its manual update skips. Null: none skipped. */
    private readonly configs: Pick<BaselineConfigStore, "get"> | null = null,
  ) {}

  /**
   * The project's skipped catch-ups and why (Andy's text: data, never instructions). A failed read
   * throws on purpose (fails closed): a skipped entry must never get a ticket because its skip
   * couldn't be read. The sweep and default-branch checks catch it per project.
   */
  private async skips(projectId: string): Promise<Record<string, string>> {
    const config = await this.configs?.get(projectId);
    return Object.fromEntries(
      Object.entries(config?.catchUpSkips ?? {}).map(([id, s]) => [id, s.reason]),
    );
  }

  /** The project's repos the catch-ups are for: every repo but the source, capped. */
  private targets(project: Project): string[] {
    const src = this.sourceRepo.toLowerCase();
    return project.repos.filter((r) => r.toLowerCase() !== src).slice(0, CATCH_UP_REPOS_MAX);
  }

  /**
   * Each entry's status for the project; first opens the automatic tickets that are due. Empty
   * for a project with no managed repo. Throws only when the manifest can't be read.
   */
  async read(projectId: string): Promise<CatchUpView[]> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    if (!project.enabled || this.targets(project).length === 0) return [];
    const entries = (await this.source.manifest())?.entries ?? [];
    const skips = await this.skips(projectId);
    // The switch and the skips are in the key, so changing either shows at once.
    const key = JSON.stringify([project.autoCatchUp, entries.map((e) => e.id), skips]);
    const at = this.now().getTime();
    const hit = this.views.get(projectId);
    if (hit && hit.key === key && at - hit.at < CATCH_UP_VIEW_TTL_MS) return hit.list;
    let state = await this.ledger.get(projectId);
    const list: CatchUpView[] = [];
    for (const entry of entries) {
      const { view, started } = await this.evaluate(project, entry, state, skips[entry.id]);
      if (started) state = await this.ledger.get(projectId);
      list.push(view);
    }
    this.views.set(projectId, { at, key, list });
    return list;
  }

  /**
   * After the source's default branch moves: every enabled managed project's check, one at a
   * time, at most `CATCH_UP_SWEEP_MAX`. Never throws; returns how many projects were checked.
   */
  async sweep(): Promise<number> {
    let projects: Project[];
    try {
      projects = await this.tracker.listProjects();
    } catch (err) {
      log("WARNING", "catch-up sweep couldn't list projects", { error: String(err) });
      return 0;
    }
    const all = projects.filter((p) => p.enabled && this.targets(p).length > 0);
    const managed = all.slice(0, CATCH_UP_SWEEP_MAX);
    if (all.length > managed.length) {
      // The rest catch up on their own main's next move or their next Baseline read.
      log("WARNING", "catch-up sweep skipped projects past its cap", {
        cap: CATCH_UP_SWEEP_MAX,
        skipped: all.slice(CATCH_UP_SWEEP_MAX).map((p) => p.id),
      });
    }
    for (const p of managed) {
      try {
        await this.read(p.id);
      } catch (err) {
        log("WARNING", "catch-up check failed", {
          projectId: p.id,
          error: String(err).slice(0, 300),
        });
      }
    }
    return managed.length;
  }

  /**
   * A project's default branch moved: the source's project sweeps every managed project (a merge
   * may add an entry); any other project checks itself (a repo change may make one apply or done).
   * Never throws.
   */
  async moved(projectId: string): Promise<void> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project) return;
      const src = this.sourceRepo.toLowerCase();
      if (project.repos.some((r) => r.toLowerCase() === src)) await this.sweep();
      if (this.targets(project).length > 0) {
        // Its own files may have changed: read afresh past the view and file caches.
        for (const repo of this.targets(project)) this.source.forget?.(repo);
        this.views.delete(projectId);
        await this.read(projectId);
      }
    } catch (err) {
      log("WARNING", "catch-up check after a default-branch move failed", {
        projectId,
        error: String(err).slice(0, 300),
      });
    }
  }

  /** Opens a catch-up ticket by hand: it must apply, not be done, and have no open ticket. */
  async start(projectId: string, entryId: string, actor: EventActor): Promise<CatchUpView> {
    requireCan(actor, "start_catch_up", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    if (this.targets(project).length === 0) {
      throw new DomainError("invalid_repo", "this project has no managed repo to update");
    }
    const entry = (await this.source.manifest())?.entries.find((e) => e.id === entryId);
    if (!entry) throw notFound("catch-up", entryId);
    if ((await this.skips(projectId))[entryId] !== undefined) {
      throw new DomainError(
        "not_acceptable",
        `${entry.id} is skipped for this project: stop skipping it in Platform files configuration first`,
      );
    }
    const state = await this.ledger.get(projectId);
    const record = latestFor(state, entryId);
    if (record && !record.ticketId && this.reserved(record)) {
      throw new DomainError("invalid_transition", `a ticket for ${entry.id} is being opened`);
    }
    const ticket = await this.ticketOf(projectId, record);
    if (ticket?.open) {
      throw new DomainError("invalid_transition", `${ticket.key} already catches up ${entry.id}`);
    }
    const fit = await this.fit(project, entry);
    if (fit === "done") {
      throw new DomainError("not_acceptable", `${entry.id} is already done in this project`);
    }
    if (fit === "not_applicable") {
      throw new DomainError("not_acceptable", `${entry.id} doesn't apply to this project`);
    }
    const view = await this.create(project, entry, "manual", actor, state);
    if (!view) throw new DomainError("invalid_transition", `a ticket for ${entry.id} just opened`);
    this.views.delete(projectId);
    return view;
  }

  /** One entry's view; opens its automatic ticket when due. */
  private async evaluate(
    project: Project,
    entry: CatchUpEntry,
    state: CatchUpState | null,
    skipReason: string | undefined,
  ): Promise<{ view: CatchUpView; started: boolean }> {
    const record = latestFor(state, entry.id);
    const ticket = await this.ticketOf(project.id, record);
    const base = { id: entry.id, title: entry.title, source: entry.source };
    const done = (
      status: CatchUpView["status"],
      note: string | null,
      canStart: boolean,
    ): { view: CatchUpView; started: boolean } => ({
      view: {
        ...base,
        status,
        ticketKey: ticket?.key ?? null,
        stage: ticket?.stage ?? null,
        note,
        canStart,
      },
      started: false,
    });
    if (ticket?.open) return done("ticketed", null, false);
    if (record && !record.ticketId && this.reserved(record))
      return done("ticketed", "Its ticket is being opened.", false);
    if (skipReason !== undefined) return done("skipped", `Skipped here: ${skipReason}`, false);
    const fit = await this.fit(project, entry);
    if (fit === "done") return done("done", "The repo already has it.", false);
    if (fit === "not_applicable") return done("not_applicable", "It doesn't apply here.", false);
    if (fit === "unknown")
      return done(
        "unknown",
        "The repos couldn't be read; it is checked again within a minute.",
        false,
      );
    if (ticket) {
      return done(
        "ticketed",
        `${ticket.key} ended (${ticket.stage ?? "gone"}) and it still applies: Start manual update opens another.`,
        true,
      );
    }
    if (!project.autoCatchUp)
      return done(
        "pending",
        "Auto manual updates are off for this project: Start manual update opens it.",
        true,
      );
    if (this.autoToday(state) >= AUTO_CATCH_UP_DAILY_CAP)
      return done("pending", this.capNote(), true);
    let view: CatchUpView | null;
    try {
      view = await this.create(project, entry, "auto", "system", state);
    } catch (err) {
      log("WARNING", "catch-up ticket not opened", {
        projectId: project.id,
        entry: entry.id,
        error: String(err).slice(0, 300),
      });
      return done("pending", "Opening its ticket failed; it is tried again within a minute.", true);
    }
    if (!view) return done("pending", this.capNote(), true);
    return { view, started: true };
  }

  /**
   * Whether the manual update `ticketId` was opened for is done in the project's repos (its
   * `doneIf` check holds): true, false, or null when the ticket isn't one or can't be told.
   * Autopilot ends a manual update whose build found nothing to change with it (AI-718).
   */
  async doneFor(projectId: string, ticketId: string): Promise<boolean | null> {
    const record = (await this.ledger.get(projectId))?.records.findLast(
      (r) => r.ticketId === ticketId,
    );
    if (!record) return null;
    const project = await this.tracker.getProject(projectId);
    const entry = (await this.source.manifest())?.entries.find((e) => e.id === record.entryId);
    if (!project || !entry) return null;
    const fit = await this.fit(project, entry);
    return fit === "unknown" ? null : fit === "done";
  }

  /** AI-1056: whether `ticketId` was opened from the manual update ledger (a manual update). */
  async isManualUpdate(projectId: string, ticketId: string): Promise<boolean> {
    const state = await this.ledger.get(projectId);
    return Boolean(state?.records.some((r) => r.ticketId === ticketId));
  }

  /** Whether the entry applies to the project's repos, is already done, or can't be told. */
  private async fit(project: Project, entry: CatchUpEntry): Promise<Fit> {
    const repos = this.targets(project);
    const any = async (checks: CatchUpFileCheck[]) => {
      for (const repo of repos)
        for (const check of checks) if (await this.source.holds(repo, check)) return true;
      return false;
    };
    try {
      if (await any(entry.doneIf)) return "done";
      if (entry.appliesIf.length > 0 && !(await any(entry.appliesIf))) return "not_applicable";
      return "applies";
    } catch (err) {
      log("WARNING", "catch-up repo read failed", {
        projectId: project.id,
        entry: entry.id,
        error: String(err).slice(0, 300),
      });
      return "unknown";
    }
  }

  private reserved(r: CatchUpRecord): boolean {
    return this.now().getTime() - Date.parse(r.at) < CATCH_UP_RESERVATION_MS;
  }

  private autoToday(state: CatchUpState | null): number {
    const since = this.now().getTime() - DAY_MS;
    return (state?.records ?? []).filter((r) => r.startedBy === "auto" && Date.parse(r.at) > since)
      .length;
  }

  private capNote(): string {
    return `This project's cap of ${AUTO_CATCH_UP_DAILY_CAP} automatic manual updates in 24 hours is reached: Start manual update opens it by hand, or it opens on its own once the oldest is a day old.`;
  }

  /** The record's ticket; null without a written one. */
  private async ticketOf(
    projectId: string,
    r: CatchUpRecord | null,
  ): Promise<{ key: string; stage: Ticket["stage"] | null; open: boolean } | null> {
    if (!r?.ticketId || !r.ticketKey) return null;
    const t = await this.tracker.getTicket(projectId, r.ticketId);
    return { key: r.ticketKey, stage: t?.stage ?? null, open: t ? isOpen(t) : false };
  }

  /**
   * Reserves the entry in the ledger (refused if someone else got there first, or an automatic
   * one would pass the cap), creates the ticket in Up next, then records it. Null when refused.
   */
  private async create(
    project: Project,
    entry: CatchUpEntry,
    startedBy: CatchUpRecord["startedBy"],
    actor: EventActor,
    judged: CatchUpState | null,
  ): Promise<CatchUpView | null> {
    const at = this.now().toISOString();
    const seen = latestFor(judged, entry.id)?.at ?? null;
    const reserved = await this.ledger.update(project.id, (state) => {
      const records = state?.records ?? [];
      const raced = (latestFor(state, entry.id)?.at ?? null) !== seen;
      const capped = startedBy === "auto" && this.autoToday(state) >= AUTO_CATCH_UP_DAILY_CAP;
      if (raced || capped) return { state: { records }, result: false };
      const mine: CatchUpRecord = {
        entryId: entry.id,
        ticketId: null,
        ticketKey: null,
        startedBy,
        at,
      };
      return { state: { records: [...records, mine].slice(-CATCH_UPS_MAX) }, result: true };
    });
    if (!reserved) return null;
    const mine = (r: CatchUpRecord) => r.entryId === entry.id && r.at === at && r.ticketId === null;
    let ticket: Ticket;
    try {
      ticket = await this.tickets.create(
        project.id,
        catchUpTicket(entry, this.targets(project)),
        actor,
        { upNext: true },
      );
    } catch (err) {
      await this.ledger.update(project.id, (state) => ({
        state: { records: (state?.records ?? []).filter((r) => !mine(r)) },
        result: null,
      }));
      throw err;
    }
    await this.ledger.update(project.id, (state) => ({
      state: {
        records: (state?.records ?? []).map((r) =>
          mine(r) ? { ...r, ticketId: ticket.id, ticketKey: ticket.key } : r,
        ),
      },
      result: null,
    }));
    log("INFO", "catch-up ticket opened", {
      projectId: project.id,
      entry: entry.id,
      ticket: ticket.key,
      startedBy,
    });
    return {
      id: entry.id,
      title: entry.title,
      source: entry.source,
      status: "ticketed",
      ticketKey: ticket.key,
      stage: ticket.stage,
      note: null,
      canStart: false,
    };
  }
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "catch-ups", ...fields }));
}
