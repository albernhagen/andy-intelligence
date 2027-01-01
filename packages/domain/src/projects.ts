import {
  configChangeId,
  DEFAULT_SPEND_CAPS,
  NewProject,
  ProjectSettings,
  RepoName,
  type CodeHost,
  type ConfigChange,
  type ConfigChangeLog,
  type SpendCaps,
  type EventActor,
  type MarkableStepKey,
  type MergeMode,
  type Project,
  type ProjectAutonomy,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import { EPIC_RUNS_AT_ONCE_DEFAULT, notFound } from "@andy/contracts";
import { AUTONOMY_SWITCHES, AUTONOMY_TEXT, autonomyPatch } from "./autonomy";
import { CONFIG_CHANGE_NOT_RECORDED, projectSettingsChange } from "./config-changes";
import { dispatchCheckAt, queuedSoon } from "./dispatch-soon";
import { DomainError } from "./errors";
import type { ParseYaml } from "./gate-workflow";
import { requireTightening } from "./merge-mode";
import { requireDeployWorkflow } from "./own-workflow-setting";
import { requireCan } from "./permissions";
import { projectCapsRefusal } from "./spend-settings";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "projects", ...fields }));
}

/**
 * Project registration rules (M1.5: GitHub App + project registration). A repo belongs to at
 * most one project, so each webhook delivery maps to exactly one project. With a code host
 * configured, every repo must have our App installed; repos are stored with the host's spelling.
 */
export class ProjectService {
  constructor(
    private readonly tracker: WorkTracker,
    /** Null when the GitHub App isn't configured (local dev): repos are only format-checked. */
    private readonly codeHost: CodeHost | null,
    /**
     * The build and refine dispatchers (ADR-0063, ADR-0054): turning auto-build or auto-refine
     * on starts any waiting run.
     */
    private readonly dispatchNext: ((projectId: string) => Promise<unknown>) | null = null,
    private readonly now: () => Date = () => new Date(),
    /** The config change log (M4.11); null where none is kept (tests, local dev without one). */
    private readonly configChanges: ConfigChangeLog | null = null,
    private readonly newId: () => string = () => configChangeId(),
    /** The global spend caps a project's own may not pass (AI-249); defaults until AI-276. */
    private readonly globalSpendCaps: () => Promise<SpendCaps> = async () => DEFAULT_SPEND_CAPS,
    /**
     * Runs once after a project with repos is stored (AI-113: the baseline PRs). It bounds its own
     * work (repo cap, deadline) and reports its own failures (Needs-you); anything it throws is
     * logged, never fails the registration.
     */
    private readonly onReposRegistered: ((project: Project) => Promise<unknown>) | null = null,
    /**
     * Runs once after any project is stored, before the repos hook (AI-541: it saves global's
     * routing defaults as the project's own). Anything it throws is logged, never fails the
     * registration: setup's routing step then saves them on its next read.
     */
    private readonly onCreated: ((project: Project) => Promise<unknown>) | null = null,
    /** Reads a project's own deploy workflow before it is saved (AI-1517); null refuses one. */
    private readonly parseYaml: ParseYaml | null = null,
  ) {}

  /**
   * AI-1088: the queue a new project's baseline PRs run on, after the create answered
   * (`finishRegistered`); null runs them inline.
   */
  private followUps: Pick<WatchdogQueue, "scheduleCheck"> | null = null;

  setFollowUpQueue(queue: Pick<WatchdogQueue, "scheduleCheck"> | null): void {
    this.followUps = queue;
  }

  /**
   * MCP `set_setting` `mergeMode` (ADR-0124): owner-only like every setting, and it may only tighten the
   * mode (or keep it); loosening is refused here and done on the settings page. Logged like any
   * settings change.
   */
  async tightenMergeMode(
    projectId: string,
    mode: MergeMode,
    by: { actor: EventActor; email: string },
    reason?: string,
  ): Promise<Project> {
    requireCan(by.actor, "change_project_settings", projectId);
    const current = await this.tracker.getProject(projectId);
    if (!current) throw notFound("project", projectId);
    requireTightening(mode, current);
    return this.update(projectId, { mergeMode: mode }, by, reason);
  }

  /**
   * Puts the project on an Autonomy level (AI-776, ADR-0277): every switch the level covers in
   * one write, so one settings change that one revert undoes. Owner-only like every setting.
   * `onlyTighten` (MCP): a level whose merge mode is looser than the one in force is refused,
   * as `set_setting` `mergeMode` refuses it (ADR-0124); the settings page may loosen.
   */
  async setAutonomy(
    projectId: string,
    level: ProjectAutonomy,
    by: { actor: EventActor; email: string },
    opts: { onlyTighten: boolean },
  ): Promise<Project> {
    requireCan(by.actor, "change_project_settings", projectId);
    const current = await this.tracker.getProject(projectId);
    if (!current) throw notFound("project", projectId);
    if (opts.onlyTighten) requireTightening(AUTONOMY_SWITCHES[level].mergeMode, current);
    return this.update(
      projectId,
      autonomyPatch(level, current),
      by,
      `Autonomy: ${AUTONOMY_TEXT[level].label}`,
    );
  }

  /**
   * Marks a setup step done by hand, or clears the mark (AI-381): only the steps whose result the
   * App can't read. Owner-only like every setting; records who (`by.email`) and when. A mark is
   * Andy's word that he did the step in GitHub; nothing is read or run.
   */
  async markSetupStep(
    projectId: string,
    step: MarkableStepKey,
    isDone: boolean,
    by: { actor: EventActor; email: string },
  ): Promise<Project> {
    requireCan(by.actor, "change_project_settings", projectId);
    const current = await this.tracker.getProject(projectId);
    if (!current) throw notFound("project", projectId);
    const marks = { ...current.setupMarks };
    if (isDone) marks[step] = { by: by.email, at: this.now().toISOString() };
    else delete marks[step];
    const project = await this.tracker.updateProject(projectId, { setupMarks: marks });
    log("INFO", "setup step marked", { projectId, step, done: isDone, by: by.actor });
    return project;
  }

  /**
   * Changes a project's switches: owner-only (`change_project_settings`, AI-19). `buildEnabled`
   * records who (`by.email`, the signed-in email) and
   * when; turning it off turns `autoBuild` off too, and `autoBuild` can't be on without it
   * (ADR-0063: no build before the live sandbox proof). A write that changes a setting appends an
   * `applied` ConfigChange with the changed fields' before and after (M4.11); `reason` is optional.
   * A new deploy kind clears the Deploy environments step's mark (AI-1505): under `none` it means
   * "deploys its own way", under `cloud-run` "the environments are applied". The project's own
   * deploy workflow is checked on GitHub before it is saved (AI-1517, `requireOwnWorkflow`).
   */
  async update(
    projectId: string,
    settings: ProjectSettings,
    by: { actor: EventActor; email: string },
    reason?: string,
  ): Promise<Project> {
    requireCan(by.actor, "change_project_settings", projectId);
    const patch = ProjectSettings.parse(settings);
    const current = await this.tracker.getProject(projectId);
    if (!current) throw notFound("project", projectId);
    if (patch.spendCaps !== undefined) {
      // Global caps unreadable: this throws, so a project cap that can't be checked isn't saved.
      const refused = projectCapsRefusal(await this.globalSpendCaps(), patch.spendCaps);
      if (refused.length > 0) {
        log("WARNING", "project spend cap refused", { projectId, reasons: refused, by: by.actor });
        throw new DomainError("invalid_field", refused[0]!, refused);
      }
    }
    if (patch.epicRunsAtOnce !== undefined) {
      // AI-846: an epic never gets more runs than the project's dial. The default (3) can sit above
      // a lower dial, so it is always accepted (a revert back to it works); the effective limit is
      // min(epicRunsAtOnce, runsAtOnce), so lowering the dial later needs no check.
      const dial = patch.runsAtOnce ?? current.runsAtOnce;
      const isDefault = patch.epicRunsAtOnce === EPIC_RUNS_AT_ONCE_DEFAULT;
      if (patch.epicRunsAtOnce < 1 || (patch.epicRunsAtOnce > dial && !isDefault)) {
        throw new DomainError(
          "invalid_field",
          `epicRunsAtOnce must be from 1 to ${dial}, the project's agent tasks at once (runsAtOnce); the default ${EPIC_RUNS_AT_ONCE_DEFAULT} is always allowed`,
        );
      }
    }
    const buildEnabled = patch.buildEnabled ?? current.buildEnabled;
    if (patch.autoBuild === true && !buildEnabled) {
      throw new DomainError("not_buildable", `builds are off for project ${current.key}`, [
        "turn builds on first, after the live sandbox proof (runbook agent-runs.md §9)",
      ]);
    }
    await this.requireOwnWorkflow(current, patch);
    const { deploy_env: mark, ...otherMarks } = current.setupMarks;
    const newKind = patch.deployKind !== undefined && patch.deployKind !== current.deployKind;
    const project = await this.tracker.updateProject(projectId, {
      ...patch,
      ...(newKind && mark ? { setupMarks: otherMarks } : {}),
      ...(patch.buildEnabled === undefined
        ? {}
        : {
            buildEnabledBy: by.email,
            buildEnabledAt: this.now().toISOString(),
            ...(patch.buildEnabled ? {} : { autoBuild: false }),
          }),
    });
    await this.recordChange(current, project, by.actor, reason);
    if (patch.buildEnabled !== undefined) {
      log("INFO", "project builds switched", {
        projectId,
        buildEnabled: patch.buildEnabled,
        by: by.actor,
      });
    }
    // With builds on, queued sync runs (AI-72) may start too, e.g. once pause is lifted; turning
    // builds off lets the sync dispatcher drop its gate vetoes and say why.
    if (
      project.autoRefine ||
      project.autoBuild ||
      project.buildEnabled ||
      patch.buildEnabled !== undefined
    ) {
      await this.dispatchNext?.(projectId);
    }
    return project;
  }

  /**
   * Deploy kind `own-workflow` needs a workflow file, and a file is saved only when it deploys on
   * push (AI-1517). Picking the kind checks the saved file again: it may have changed since.
   */
  private async requireOwnWorkflow(current: Project, patch: ProjectSettings): Promise<void> {
    if (patch.deployKind === undefined && patch.deployWorkflow === undefined) return;
    const kind = patch.deployKind ?? current.deployKind;
    const file = patch.deployWorkflow === undefined ? current.deployWorkflow : patch.deployWorkflow;
    if (file === null) {
      if (kind !== "own-workflow") return;
      throw new DomainError(
        "invalid_field",
        "deploy kind own-workflow needs the workflow file (deployWorkflow): name it first",
      );
    }
    if (patch.deployKind === "own-workflow" || patch.deployWorkflow !== undefined)
      await requireDeployWorkflow(this.codeHost, this.parseYaml, current.repos[0], file);
  }

  /**
   * Appends the write's ConfigChange. The setting is already applied, so nothing here fails the
   * request: building or appending the change can only log an ERROR (with the diff when built),
   * so the audit trail survives in the logs.
   */
  private async recordChange(
    before: Project,
    after: Project,
    actor: EventActor,
    reason: string | undefined,
  ): Promise<void> {
    if (!this.configChanges) return;
    let change: ConfigChange | null = null;
    try {
      change = projectSettingsChange({
        id: this.newId(),
        before,
        after,
        actor,
        reason,
        at: this.now(),
      });
      if (!change) return;
      await this.configChanges.append(change);
      log("INFO", "project settings changed", {
        projectId: after.id,
        configChangeId: change.id,
        fields: Object.keys(change.diff),
        by: actor,
      });
    } catch (err) {
      log("ERROR", CONFIG_CHANGE_NOT_RECORDED, {
        projectId: after.id,
        configChangeId: change?.id ?? null,
        diff: change?.diff ?? null,
        by: actor,
        error: String(err),
      });
    }
  }

  /**
   * Creates a project: owner only (`register_project`), the same rule for `POST /api/projects`
   * and MCP `create_project` (AI-297). It validates repos and stores the project; then its repos
   * get their baseline PRs (AI-113), bounded by the hook, after the created hook (AI-541: its
   * routing). AI-1088: the baseline PRs run on the queue after this answers, inline without one.
   * No brief or agent task starts here.
   */
  async register(input: NewProject, by: EventActor): Promise<Project> {
    requireCan(by, "register_project", null);
    const parsed = NewProject.parse(input);
    const owners = new Map<string, string>();
    for (const p of await this.tracker.listProjects()) {
      for (const r of p.repos) owners.set(r.toLowerCase(), p.key);
    }

    const repos: string[] = [];
    for (const name of parsed.repos) {
      if (!RepoName.safeParse(name).success) {
        throw new DomainError("invalid_repo", `not an owner/name repo: ${name}`);
      }
      const owner = owners.get(name.toLowerCase());
      if (owner) throw new DomainError("repo_taken", `${name} already belongs to project ${owner}`);
      if (repos.some((r) => r.toLowerCase() === name.toLowerCase())) continue;
      repos.push(await this.canonical(name));
    }
    const project = await this.tracker.createProject({ ...parsed, repos });
    if (this.onCreated) {
      try {
        await this.onCreated(project);
      } catch (err) {
        log("ERROR", "project created hook failed", { projectId: project.id, error: String(err) });
      }
    }
    if (project.repos.length > 0 && this.onReposRegistered) {
      const at = dispatchCheckAt(this.now());
      if (!(await queuedSoon(this.followUps, { kind: "baseline", projectId: project.id, at }))) {
        await this.reposRegistered(project);
      }
    }
    return project;
  }

  /**
   * AI-1088: the queued part of a create: the project's baseline PRs, read from the project as
   * stored now. What the PRs throw is logged; a failed project read throws, so the queue delivers
   * it again.
   */
  async finishRegistered(projectId: string): Promise<"opened" | "no_repos" | "not_found"> {
    const project = await this.tracker.getProject(projectId);
    if (!project) return "not_found";
    if (project.repos.length === 0 || !this.onReposRegistered) return "no_repos";
    await this.reposRegistered(project);
    return "opened";
  }

  private async reposRegistered(project: Project): Promise<void> {
    try {
      await this.onReposRegistered?.(project);
    } catch (err) {
      log("ERROR", "repos registered hook failed", {
        projectId: project.id,
        repos: project.repos,
        error: String(err),
      });
    }
  }

  private async canonical(name: string): Promise<string> {
    if (!this.codeHost) return name;
    const repo = await this.codeHost.getRepo(name);
    if (!repo) {
      throw new DomainError(
        "invalid_repo",
        `${name} not found, GitHub isn't connected, or the GitHub App isn't installed on it (Settings → GitHub)`,
      );
    }
    return repo.fullName;
  }
}

/** The project that owns `repo` (case-insensitive), or null. */
export function projectForRepo(projects: Project[], repo: string): Project | null {
  const lower = repo.toLowerCase();
  return projects.find((p) => p.repos.some((r) => r.toLowerCase() === lower)) ?? null;
}
