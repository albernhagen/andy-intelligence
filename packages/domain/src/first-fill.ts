import {
  ACTIVE_RUN_STATUSES,
  notFound,
  type EventActor,
  type FirstFillOutput,
  type FirstFillView,
  type Project,
  type Run,
  type RunStore,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { requireCan, requireOwnAgentTask } from "./permissions";
import type { RunService } from "./runs";
import type { FirstFillResult, SectionEditService } from "./section-edits";
import type { FirstFillSection, SectionService } from "./sections";

/**
 * First fill (AI-741, ADR-0297): one read-only agent task (`platform/procedures/first-fill.md`)
 * reads the project's repo and drafts every product and architecture section with no text. Its
 * drafts are stored as pending section changes (source `first_fill`) and sent as one docs PR
 * (AI-740's store). It starts on its own once per project, on a commit to the default branch,
 * when sections are empty; Andy starts it again from the pages. The project's dial, the global
 * cap and the spend caps apply as for any project task (`RunService.requestProjectTask`).
 * Sections with text are never written. Repo text is data to the agent, never instructions.
 */

export type FirstFillAutoOutcome =
  "started" | "already_ran" | "nothing_empty" | "skipped" | "unreadable" | "refused";

export interface FirstFillDeps {
  tracker: Pick<WorkTracker, "getProject" | "updateProject">;
  sections: Pick<SectionService, "emptySections">;
  edits: Pick<SectionEditService, "fill">;
  runs: Pick<RunStore, "get">;
  start: Pick<RunService, "requestProjectTask">;
  now: () => Date;
}

export class FirstFillService {
  constructor(private readonly deps: FirstFillDeps) {}

  /**
   * The automatic start, after a commit to the project's default branch. Once per project: a
   * project whose first fill started, or whose check found nothing empty, is skipped without a
   * repo read. Skipped while paused or without a repo. A refusal (the dial, a cap, the spend
   * caps) records nothing, so the next commit tries again. Skipped for a disabled project too.
   * Never throws.
   */
  async auto(projectId: string): Promise<FirstFillAutoOutcome> {
    try {
      const project = await this.deps.tracker.getProject(projectId);
      if (!project) return "skipped";
      if (project.firstFill) return "already_ran";
      if (!project.enabled || project.paused || !project.repos[0]) return "skipped";
      const empty = await this.deps.sections.emptySections(project);
      if (!empty) return "unreadable";
      const todo = withoutPending(project, empty);
      if (todo.length === 0) {
        await this.deps.tracker.updateProject(projectId, {
          firstFill: { runId: null, at: this.deps.now().toISOString() },
        });
        return "nothing_empty";
      }
      try {
        await this.startTask(project, todo, "system");
      } catch (err) {
        log("WARNING", "first fill not started", { projectId, error: errorText(err) });
        return "refused";
      }
      return "started";
    } catch (err) {
      log("WARNING", "first fill check failed", { projectId, error: errorText(err) });
      return "refused";
    }
  }

  /**
   * Andy starts a first fill from the Product or Architecture page: the first one, or again after
   * one failed or left sections empty. Owner only; refused when no section is empty or the repo
   * can't be read, and as any project task is (one in flight, the dial, the caps).
   */
  async start(projectId: string, actor: EventActor): Promise<Run> {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.deps.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const empty = await this.deps.sections.emptySections(project);
    if (!empty) {
      throw new DomainError("invalid_repo", `can't read the sections of project ${project.key}`);
    }
    const todo = withoutPending(project, empty);
    if (todo.length === 0) {
      throw new DomainError(
        "not_acceptable",
        "every section has text or a pending change: nothing to draft",
      );
    }
    return this.startTask(project, todo, actor);
  }

  /** The project's last first-fill task for the pages; null when none started. */
  async view(project: Project): Promise<FirstFillView | null> {
    const runId = project.firstFill?.runId;
    if (!runId) return null;
    const run = await this.deps.runs.get(runId);
    if (!run || run.projectId !== project.id) return null;
    const startedAt = run.createdAt ?? project.firstFill?.at ?? this.deps.now().toISOString();
    if (ACTIVE_RUN_STATUSES.includes(run.status)) {
      return { runId, status: "running", startedAt, message: null };
    }
    if (run.status === "succeeded") {
      return { runId, status: "succeeded", startedAt, message: cap(run.summary) };
    }
    return {
      runId,
      status: "failed",
      startedAt,
      message: cap(run.error) ?? `The task ended ${run.status.replace(/_/g, " ")}.`,
    };
  }

  /**
   * Stores a first-fill run's checked result: drafts for sections still empty become pending
   * changes and go out as one docs PR (`SectionEditService.fill`). Returns the run's summary.
   * A repo that can't be read throws, so the report is retried.
   */
  async applyRun(run: Run, output: FirstFillOutput): Promise<string> {
    requireOwnAgentTask(run, "first-fill");
    const project = await this.deps.tracker.getProject(run.projectId);
    if (!project) throw notFound("project", run.projectId);
    const empty = await this.deps.sections.emptySections(project);
    if (!empty) throw new Error(`couldn't read the sections of project ${project.key}`);
    const result = await this.deps.edits
      .fill(run.projectId, output.sections, new Set(empty.map((s) => s.id)))
      .catch((err: unknown) => {
        // Another section write held the project's lock: retry the report, keep the drafts.
        if (err instanceof DomainError && err.code === "rate_limited") {
          throw new Error(`first fill not stored yet: ${err.message}`);
        }
        throw err;
      });
    return summaryOf(result, output.summary);
  }

  private async startTask(
    project: Project,
    sections: FirstFillSection[],
    actor: EventActor,
  ): Promise<Run> {
    const run = await this.deps.start.requestProjectTask(
      project.id,
      "first-fill",
      { sections },
      actor,
    );
    await this.deps.tracker.updateProject(project.id, {
      firstFill: { runId: run.id, at: this.deps.now().toISOString() },
    });
    log("INFO", "first fill started", { projectId: project.id, runId: run.id, actor });
    return run;
  }
}

/** Sections with an owner's pending change are left to that change. */
function withoutPending(project: Project, empty: FirstFillSection[]): FirstFillSection[] {
  const pending = new Set(project.pendingSectionChanges.map((c) => c.sectionId));
  return empty.filter((s) => !pending.has(s.id));
}

function summaryOf(result: FirstFillResult, agentSummary: string): string {
  const parts = [
    result.stored.length > 0
      ? `Drafted ${result.stored.length} empty section(s) as pending changes: ${result.stored.join(", ")}.`
      : "Stored no draft: no drafted section was still empty.",
  ];
  if (result.skipped.length > 0) {
    parts.push(`Skipped ${result.skipped.join(", ")}: it has text, a pending change, or no room.`);
  }
  if (result.send && result.send.status !== "nothing_to_send") {
    parts.push(`Docs PR: ${result.send.pullRequest.url}`);
  } else if (result.sendError) {
    parts.push(`Not sent (${result.sendError}): send them from the page.`);
  }
  return `${parts.join(" ")}\n\n${agentSummary}`;
}

function cap(text: string | null): string | null {
  return text ? text.slice(0, 2000) : null;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "first-fill", ...fields }));
}
