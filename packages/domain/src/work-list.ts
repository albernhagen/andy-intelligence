import {
  Stage,
  compareRanks,
  notFound,
  type BoardTicket,
  type Project,
  type WorkTracker,
} from "@andy/contracts";
import { openBlockers } from "./status-line";
import {
  WORK_VIEWS,
  addNeedsYouParts,
  needsYouParts,
  workViewCounts,
  workViews,
  type NeedsYouParts,
  type WorkView,
} from "./work-views";
import { nowSince, nowStrip, type NowStrip } from "./now";

/** Projects one work list reads (ADR-0028); past it the list says `truncated`. */
export const MAX_WORK_PROJECTS = 50;
/** Tickets one work list returns (ADR-0028); past it the list says `truncated`. */
export const MAX_WORK_TICKETS = 200;

/** A ticket in a work list: its board card, plus the keys of blockers not finished yet. */
export type WorkTicket = BoardTicket & { blockers: string[] };

export type WorkProject = {
  id: string;
  key: string;
  name: string;
  /** Tickets in the view in this project, before the ticket cap: past it, more than `tickets`. */
  count: number;
  tickets: WorkTicket[];
};

export type WorkList = {
  view: WorkView;
  /** Open tickets per view across the projects read (the first 50 by key): the chips' counts. */
  counts: Record<WorkView, number>;
  /** The Needs-you chip's number (the header's tickets) and its named parts (AI-347). */
  needsYou: NeedsYouParts;
  /** Tickets with an agent task queued or running now, across the projects read (AI-545). */
  running: number;
  projects: WorkProject[];
  truncated: boolean;
};

/** The board's cached read (BoardReader), so a work poll costs what board polls cost. */
export interface BoardSource {
  tickets(projectId: string): Promise<BoardTicket[]>;
}

const STAGES: readonly Stage[] = Stage.options;

/**
 * One fixed work view across projects (AI-198, ADR-0108 decision 5): every project's open
 * tickets in the view, grouped by project (key order), each project's by stage then rank.
 * Reads the project list and each project's board through the board's read cache: a poll while
 * nothing changed reads the projects and one version counter per project (ADR-0126).
 */
export class WorkReader {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly board: BoardSource,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** The project, or the first 50 by key with whether more were left out. */
  private async projects(projectId?: string): Promise<{ projects: Project[]; truncated: boolean }> {
    let projects: Project[];
    let truncated = false;
    if (projectId) {
      const project = await this.tracker.getProject(projectId);
      if (!project) throw notFound("project", projectId);
      projects = [project];
    } else {
      const all = [...(await this.tracker.listProjects())].sort((a, b) =>
        a.key.localeCompare(b.key),
      );
      truncated = all.length > MAX_WORK_PROJECTS;
      projects = all.slice(0, MAX_WORK_PROJECTS);
    }
    return { projects, truncated };
  }

  /**
   * The inbox's Now strip (AI-545): running, stuck and shipped since `since` (the start of
   * Andy's day; 24 hours when absent), from the same cached boards as `list`.
   */
  async now(projectId?: string, since?: string): Promise<NowStrip & { truncated: boolean }> {
    const { projects, truncated } = await this.projects(projectId);
    const boards = await Promise.all(
      projects.map(async (project) => ({ project, tickets: await this.board.tickets(project.id) })),
    );
    const at = this.clock();
    const strip = nowStrip(boards, at, nowSince(since, at));
    return { ...strip, truncated };
  }

  async list(view: WorkView, projectId?: string): Promise<WorkList> {
    const read = await this.projects(projectId);
    const projects = read.projects;
    let truncated = read.truncated;
    const boards = await Promise.all(projects.map((p) => this.board.tickets(p.id)));
    const counts = Object.fromEntries(WORK_VIEWS.map((v) => [v, 0])) as Record<WorkView, number>;
    let needsYou: NeedsYouParts = { tickets: 0, stale: 0, toPickWorker: 0 };
    let running = 0;
    let room = MAX_WORK_TICKETS;
    // One clock for the New view (AI-986), so a fake one in tests ages tickets out.
    const now = this.clock().getTime();
    const groups: WorkProject[] = projects.map((project, i) => {
      const tickets = boards[i]!;
      const byId = new Map(tickets.map((t) => [t.id, t]));
      const projectCounts = workViewCounts(tickets, byId, now);
      for (const v of WORK_VIEWS) counts[v] += projectCounts[v];
      needsYou = addNeedsYouParts(needsYou, needsYouParts(tickets));
      running += tickets.filter((t) => t.summary.run && !t.archived).length;
      const matches = tickets
        .filter((t) => workViews(t, byId, now).includes(view))
        .sort(
          (a, b) =>
            STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || compareRanks(a.rank, b.rank),
        );
      const kept = matches.slice(0, room);
      room -= kept.length;
      if (kept.length < matches.length) truncated = true;
      return {
        id: project.id,
        key: project.key,
        name: project.name,
        count: matches.length,
        tickets: kept.map((t) => ({ ...t, blockers: openBlockers(t, byId).map((b) => b.key) })),
      };
    });
    return {
      view,
      counts,
      needsYou,
      running,
      projects: groups.filter((g) => g.count > 0),
      truncated,
    };
  }
}
