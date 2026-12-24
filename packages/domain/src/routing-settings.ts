import type { ProviderKey } from "@andy/contracts";
import {
  configChangeId,
  CONFIG_CHANGE_LIST_MAX,
  ConfigChange,
  DEFAULT_ROUTING,
  GLOBAL_ENTITY_ID,
  WorkTrackerError,
  RoutingConfigInput,
  TIER_HARNESS,
  notFound,
  type ConfigChangeLog,
  type EventActor,
  type ProviderRouting,
  type Route,
  type Size,
  type StepGroup,
  type StepTier,
  type RoutingConfig,
  type RoutingConfigStore,
  type TierKey,
  type WorkTracker,
} from "@andy/contracts";
import {
  CONFIG_CHANGE_NOT_RECORDED,
  changeActor,
  revertReason,
  type SettingsDiff,
} from "./config-changes";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";
import { alwaysOnProviders, withAlwaysOn } from "./route-resolver";
import { routeProblem } from "./routing-rules";

/**
 * Routing settings (AI-239: M9.7): read and edit the global and per-project routing config for
 * the REST routes and MCP alike. Every save is owner-only (`change_routing`), every route must
 * pass `routeProblem` (AI-231: M9.4), and a project keeps its always-on providers on (AI-435,
 * ADR-0175). A project's config replaces global's defaults; it isn't checked against them. Each accepted
 * save appends one ConfigChange (entity `routing`), so it is audited with who changed what.
 */

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "routing-settings", ...fields }));
}

/** The editable part of a config: what a save sends. */
export type RoutingFields = Pick<RoutingConfig, "providers" | "tiers" | "groups" | "sizeTiers">;

/**
 * What a REST save sends: `sizeTiers` (AI-634) may be left out (an older client), and then the
 * stored ones stay as they are rather than resetting to defaults.
 */
export type RoutingSaveFields = Omit<RoutingFields, "sizeTiers"> & {
  sizeTiers?: RoutingFields["sizeTiers"] | undefined;
};

/** A project's routing: its own config (null when it follows global) and what applies. */
export interface ProjectRouting {
  projectId: string;
  config: RoutingConfig | null;
  /** The project's config when it has one, else global's defaults; always-on providers on. */
  effective: RoutingConfig;
}

const FIELDS = ["providers", "tiers", "groups", "sizeTiers"] as const;

/** The change log's reason for a confirm (AI-439). */
export const CONFIRM_REASON = "Confirmed the routing at setup";

/** The change log's reason when a new project saves the global defaults as its own (AI-541). */
const CREATED_REASON = "Saved the global defaults when the project was created";

/** The change log's reason when an existing project without routing saves them once (AI-541). */
export const BACKFILL_REASON = "Saved the global defaults as this project's routing";

/** The ConfigChange entity of a routing save (AI-239). */
export const ROUTING_ENTITY = "routing";

/** Projects one routing overview reads (ADR-0028); past it the view says it was cut short. */
export const ROUTING_VIEW_MAX_PROJECTS = 50;

export class RoutingSettings {
  constructor(
    private readonly store: RoutingConfigStore,
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly changes: ConfigChangeLog | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /** Runs after a project's config is saved (AI-868: Autopilot starts what it unblocked). */
  private projectSaved: ((projectId: string) => Promise<void>) | null = null;

  /** Sets what runs after a project's save; it must not throw (a failure is logged). */
  onProjectSaved(hook: ((projectId: string) => Promise<void>) | null): void {
    this.projectSaved = hook;
  }

  async global(): Promise<RoutingConfig> {
    return this.store.getGlobal();
  }

  /**
   * Global and the routing of each of `projectIds` (at most ROUTING_VIEW_MAX_PROJECTS, ADR-0028):
   * global is read once, then one config read per project. `truncated` when ids were dropped.
   */
  async overview(
    projectIds: string[],
  ): Promise<{ global: RoutingConfig; projects: ProjectRouting[]; truncated: boolean }> {
    const ids = projectIds.slice(0, ROUTING_VIEW_MAX_PROJECTS);
    const [global, configs] = await Promise.all([
      this.store.getGlobal(),
      Promise.all(ids.map((id) => this.store.getProject(id))),
    ]);
    return {
      global,
      projects: ids.map((projectId, i) => {
        const config = configs[i] ?? null;
        return { projectId, config, effective: effectiveConfig(projectId, config, global) };
      }),
      truncated: projectIds.length > ids.length,
    };
  }

  async project(projectId: string): Promise<ProjectRouting> {
    await this.requireProject(projectId);
    const [global, config] = await Promise.all([
      this.store.getGlobal(),
      this.store.getProject(projectId),
    ]);
    return { projectId, config, effective: effectiveConfig(projectId, config, global) };
  }

  /** Saves the global config. `ifUpdatedAt` is the `updatedAt` read (null: never stored). */
  async putGlobal(
    fields: RoutingSaveFields,
    ifUpdatedAt: string | null,
    actor: EventActor,
    reason?: string,
  ): Promise<RoutingConfig> {
    requireCan(actor, "change_routing", null);
    const before = await this.store.getGlobal();
    const input = this.input(null, {
      ...fields,
      sizeTiers: fields.sizeTiers ?? before.sizeTiers,
    });
    const saved = await this.store.put(input, ifUpdatedAt);
    await this.record(null, before, saved, actor, reason);
    return saved;
  }

  /**
   * Saves a project's config (AI-435, ADR-0175): it replaces global's defaults for that project,
   * so it isn't compared with global. Refused when it turns off a provider the project must keep
   * on (`ALWAYS_ON_PROVIDERS`).
   */
  async putProject(
    projectId: string,
    fields: RoutingSaveFields,
    ifUpdatedAt: string | null,
    actor: EventActor,
    reason?: string,
  ): Promise<RoutingConfig> {
    requireCan(actor, "change_routing", projectId);
    await this.requireProject(projectId);
    return this.saveProject(projectId, fields, ifUpdatedAt, actor, reason);
  }

  /**
   * A project save after the caller's permission check: validated, stored, logged. Left-out
   * `sizeTiers` (AI-634) keep the stored ones, or global's when the project has none.
   */
  private async saveProject(
    projectId: string,
    fields: RoutingSaveFields,
    ifUpdatedAt: string | null,
    actor: EventActor,
    reason: string | undefined,
  ): Promise<RoutingConfig> {
    const before = await this.store.getProject(projectId);
    const base = fields.sizeTiers ? null : (before ?? (await this.store.getGlobal()));
    const input = this.input(projectId, {
      ...fields,
      sizeTiers: fields.sizeTiers ?? base?.sizeTiers ?? DEFAULT_ROUTING.sizeTiers,
    });
    const off = alwaysOnProblems(projectId, input);
    if (off.length > 0) {
      throw new DomainError("invalid_field", "this project must keep a provider on", off);
    }
    const saved = await this.store.put(input, ifUpdatedAt);
    await this.record(projectId, before, saved, actor, reason);
    await this.projectSaved?.(projectId).catch((err: unknown) =>
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "after routing save failed",
          component: "routing-settings",
          projectId,
          error: String(err),
        }),
      ),
    );
    return saved;
  }

  /**
   * Confirms a project's routing (AI-439): saves what it runs on now (global's defaults, always-on
   * providers on) as its own config, so a later change to global doesn't move it. A project that
   * already has its own config is confirmed: it is returned unchanged, nothing is saved or logged.
   */
  async confirmProject(projectId: string, actor: EventActor): Promise<RoutingConfig> {
    requireCan(actor, "change_routing", projectId);
    const { config, effective } = await this.project(projectId);
    if (config) return config;
    return this.putProject(projectId, pick(effective), null, actor, CONFIRM_REASON);
  }

  /**
   * Saves global's defaults as a project's own routing when it has none (AI-541), so setup's
   * routing step needs no click (automation by default). The system's rule, not a person's
   * action: no permission check. Idempotent: a project with its own config is returned unchanged,
   * and a concurrent save that got there first (create-if-absent conflict) is read back.
   */
  async saveDefaults(projectId: string, why: "created" | "backfill"): Promise<RoutingConfig> {
    const reason = why === "created" ? CREATED_REASON : BACKFILL_REASON;
    const { config, effective } = await this.project(projectId);
    if (config) return config;
    try {
      return await this.saveProject(projectId, pick(effective), null, "system", reason);
    } catch (err) {
      if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      const saved = await this.store.getProject(projectId);
      if (saved) return saved;
      throw err;
    }
  }

  /** Replaces one tier's routes, global (`projectId` null) or a project's. */
  async setTierRoutes(
    projectId: string | null,
    tier: TierKey,
    routes: Route[],
    actor: EventActor,
    reason?: string,
  ): Promise<RoutingConfig> {
    return this.edit(projectId, actor, reason, (f) => ({
      ...f,
      tiers: { ...f.tiers, [tier]: routes },
    }));
  }

  /** Sets one provider's switch and levels, global or a project's. */
  async setProvider(
    projectId: string | null,
    provider: ProviderKey,
    settings: ProviderRouting,
    actor: EventActor,
    reason?: string,
  ): Promise<RoutingConfig> {
    return this.edit(projectId, actor, reason, (f) => ({
      ...f,
      providers: { ...f.providers, [provider]: settings },
    }));
  }

  /** Sets which tier one step group uses, for every step in it (AI-777), global or a project's. */
  async setGroupTier(
    projectId: string | null,
    group: StepGroup,
    tier: StepTier,
    actor: EventActor,
    reason?: string,
  ): Promise<RoutingConfig> {
    return this.edit(projectId, actor, reason, (f) => ({
      ...f,
      groups: { ...f.groups, [group]: tier },
    }));
  }

  /** Sets which tier tickets of one size run on, for steps set to `by_size` (AI-634). */
  async setSizeTier(
    projectId: string | null,
    size: Size,
    tier: TierKey,
    actor: EventActor,
    reason?: string,
  ): Promise<RoutingConfig> {
    return this.edit(projectId, actor, reason, (f) => ({
      ...f,
      sizeTiers: { ...f.sizeTiers, [size]: tier },
    }));
  }

  /**
   * One change to global (`projectId` null) or a project's config (starting from global when it
   * has none), saved against what was read, so a concurrent save is a conflict.
   */
  private async edit(
    projectId: string | null,
    actor: EventActor,
    reason: string | undefined,
    change: (fields: RoutingFields) => RoutingFields,
  ): Promise<RoutingConfig> {
    requireCan(actor, "change_routing", projectId);
    if (projectId === null) {
      const current = await this.store.getGlobal();
      return this.putGlobal(change(pick(current)), current.updatedAt, actor, reason);
    }
    const { config, effective } = await this.project(projectId);
    return this.putProject(
      projectId,
      change(pick(effective)),
      config?.updatedAt ?? null,
      actor,
      reason,
    );
  }

  /** The config to store, checked: its shape, then every route's compatibility. */
  private input(projectId: string | null, fields: RoutingFields): RoutingConfigInput {
    // Reading drops a tier route on another agent tool (ADR-0273); a save names it instead.
    const offTool = Object.entries(fields.tiers).flatMap(([tier, routes]) =>
      routes.flatMap((route, i) =>
        route.harness === TIER_HARNESS
          ? []
          : [
              `tier ${tier}, route ${i + 1}: a tier's routes run on agent tool ${TIER_HARNESS} only`,
            ],
      ),
    );
    if (offTool.length > 0) throw new DomainError("invalid_field", "a route can't run", offTool);
    const parsed = RoutingConfigInput.safeParse({
      scope: projectId === null ? "global" : "project",
      projectId,
      ...fields,
    });
    if (!parsed.success) {
      throw new DomainError(
        "invalid_field",
        "the routing config isn't valid",
        parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`),
      );
    }
    const problems = Object.entries(parsed.data.tiers).flatMap(([tier, routes]) =>
      routes.flatMap((route, i) => {
        const problem = routeProblem(route);
        return problem ? [`tier ${tier}, route ${i + 1}: ${problem}`] : [];
      }),
    );
    if (problems.length > 0) {
      throw new DomainError("invalid_field", "a route can't run", problems);
    }
    return parsed.data;
  }

  /**
   * Appends the save's ConfigChange. The config is already stored, so nothing here fails the
   * request: a failure logs an ERROR with the diff (the same message the projects alert matches).
   */
  private async record(
    projectId: string | null,
    before: RoutingConfig | null,
    after: RoutingConfig,
    actor: EventActor,
    reason: string | undefined,
  ): Promise<void> {
    const diff = routingDiff(before, after);
    if (!this.changes || Object.keys(diff).length === 0) return;
    const at = this.now().toISOString();
    const id = this.newId();
    try {
      await this.changes.append(
        ConfigChange.parse({
          id,
          entity: ROUTING_ENTITY,
          entityId: projectId ?? GLOBAL_ENTITY_ID,
          projectId,
          diff,
          actor: changeActor(actor),
          reason: reason?.trim() ?? "",
          status: "applied",
          createdAt: at,
          appliedAt: at,
        }),
      );
      log("INFO", "routing changed", {
        projectId,
        configChangeId: id,
        fields: Object.keys(diff),
        by: actor,
      });
    } catch (err) {
      log("ERROR", CONFIG_CHANGE_NOT_RECORDED, {
        projectId,
        configChangeId: id,
        diff,
        by: actor,
        error: String(err),
      });
    }
  }

  /**
   * Global routing's changes, newest first, at most `limit` (capped, ADR-0028; AI-275). Global
   * routing is the owner's (`change_routing`), so is its log.
   */
  async globalChanges(actor: EventActor, limit = CONFIG_CHANGE_LIST_MAX): Promise<ConfigChange[]> {
    requireCan(actor, "change_routing", null);
    return this.requireLog().listGlobal(ROUTING_ENTITY, limit);
  }

  /**
   * Reverts one applied routing change, global or a project's (AI-275): each part it changed goes
   * back to its before value through the normal save, so the result is validated
   * (`routeProblem`, and for a project its always-on providers), stored against the current version
   * and logged as a new change; then the original is marked `reverted`. Refused when a later
   * change touched the same parts, when the stored config no longer holds the change's values,
   * and for a project's first save (there is no config to go back to), and when the before values
   * turn off a provider the project must keep on (the save refuses it).
   */
  async revert(
    changeId: string,
    actor: EventActor,
    /**
     * The caller's project access (AI-252): a project's change the caller can't read is not found,
     * as an unknown one. Callers that already checked the project (its settings log) may omit it.
     */
    canRead?: (projectId: string) => Promise<boolean>,
  ): Promise<{ config: RoutingConfig; reverted: ConfigChange }> {
    requireCan(actor, "change_routing", null);
    const changes = this.requireLog();
    const change = await changes.get(changeId);
    if (!change || change.entity !== ROUTING_ENTITY) throw notFound("config change", changeId);
    const projectId = change.entityId === GLOBAL_ENTITY_ID ? null : change.entityId;
    if (projectId !== null && canRead && !(await canRead(projectId))) {
      throw notFound("config change", changeId);
    }
    requireCan(actor, "change_routing", projectId);
    if (change.status !== "applied") {
      throw new DomainError("not_revertible", `config change ${change.id} is ${change.status}`, [
        "only an applied change can be reverted",
      ]);
    }
    if (projectId !== null) await this.requireProject(projectId);
    const current =
      projectId === null ? await this.store.getGlobal() : await this.store.getProject(projectId);
    const logged =
      projectId === null
        ? await changes.listGlobal(ROUTING_ENTITY)
        : (await changes.listForProject(projectId)).filter((c) => c.entity === ROUTING_ENTITY);
    // A revert whose save was logged but whose mark failed: finish the mark, don't save again.
    // Only a later owner change with exactly this revert's reason, while the config still holds
    // the change's before values, counts.
    if (current && revertedEarlier(change, current, logged)) {
      const reverted = await this.markReverted(change, actor);
      log("INFO", "routing change revert completed", { projectId, configChangeId: change.id });
      return { config: current, reverted };
    }
    const refusal = routingRevertRefusal(change, current, logged);
    if (refusal) throw refusal;

    const restored = { ...pick(current!) };
    for (const [field, value] of Object.entries(change.diff)) {
      (restored as Record<string, unknown>)[field] = (value as { from: unknown }).from;
    }
    const reason = revertReason(change.id);
    const config =
      projectId === null
        ? await this.putGlobal(restored, current!.updatedAt, actor, reason)
        : await this.putProject(projectId, restored, current!.updatedAt, actor, reason);
    const reverted = await this.markReverted(change, actor);
    log("INFO", "routing change reverted", { projectId, configChangeId: change.id, by: actor });
    return { config, reverted };
  }

  /** A `conflict` means another revert marked it first: a 409. Anything else logs and surfaces. */
  private async markReverted(change: ConfigChange, actor: EventActor): Promise<ConfigChange> {
    try {
      return await this.requireLog().markReverted(change.id, actor, this.now().toISOString());
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        throw new DomainError("not_revertible", `config change ${change.id} is already reverted`);
      }
      log("ERROR", "routing change not marked reverted", {
        configChangeId: change.id,
        by: actor,
        error: String(err),
      });
      throw err;
    }
  }

  private requireLog(): ConfigChangeLog {
    if (!this.changes) {
      throw new DomainError("not_revertible", "the config change log isn't configured");
    }
    return this.changes;
  }

  private async requireProject(projectId: string): Promise<void> {
    if (!(await this.tracker.getProject(projectId))) throw notFound("project", projectId);
  }
}

const pick = (c: RoutingConfig): RoutingFields => ({
  providers: c.providers,
  tiers: c.tiers,
  groups: c.groups,
  sizeTiers: c.sizeTiers,
});

/** Before and after of each changed part (providers, tiers, groups, sizeTiers); `from` null on a first save. */
export function routingDiff(before: RoutingConfig | null, after: RoutingConfig): SettingsDiff {
  const diff: SettingsDiff = {};
  for (const field of FIELDS) {
    const from = before ? before[field] : null;
    if (JSON.stringify(from) !== JSON.stringify(after[field])) {
      diff[field] = { from, to: after[field] };
    }
  }
  return diff;
}

/** The routing a project reads as applying: its config or global's, always-on providers on. */
function effectiveConfig(
  projectId: string,
  config: RoutingConfig | null,
  global: RoutingConfig,
): RoutingConfig {
  const base = config ?? global;
  const providers = withAlwaysOn(projectId, base.providers);
  return providers === base.providers ? base : { ...base, providers };
}

/** Each always-on provider `fields` turns off for `projectId`, one line each; empty when none. */
export function alwaysOnProblems(projectId: string | null, fields: RoutingFields): string[] {
  return alwaysOnProviders(projectId)
    .filter((k) => !fields.providers[k].enabled)
    .map((k) => `provider ${k} stays on for this project`);
}

/**
 * Why `change` can't be reverted against `current`, or null (AI-275): a later logged change
 * touched one of its parts (named, newest first), a part
 * no longer holds the change's `to` value (written outside the log), or its `from` is null (a
 * project's first save: there was no config before). `logged` is the same config's log.
 */
export function routingRevertRefusal(
  change: ConfigChange,
  current: RoutingConfig | null,
  logged: ConfigChange[],
): DomainError | null {
  const parts = Object.keys(change.diff);
  // Logged before step groups (AI-777): `steps` / `modes` no longer exist on the config.
  const legacy = parts.filter((f) => !(FIELDS as readonly string[]).includes(f));
  if (legacy.length > 0) {
    return new DomainError(
      "not_revertible",
      `config change ${change.id} changed ${legacy.join(", ")}, made before step groups`,
      ["edit the routing instead"],
    );
  }
  const newer = logged
    // Strictly later: two saves in one millisecond can't be ordered by time, and a later one that
    // changed a part fails the `to` check below anyway.
    .filter((c) => c.id !== change.id && c.createdAt > change.createdAt)
    .filter((c) => Object.keys(c.diff).some((f) => parts.includes(f)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (newer) {
    const touched = Object.keys(newer.diff).filter((f) => parts.includes(f));
    return new DomainError(
      "not_revertible",
      `${touched.join(", ")} changed since, by config change ${newer.id} at ${newer.createdAt}`,
      ["revert the newer change first, or edit the routing directly"],
    );
  }
  const diff = change.diff as Record<string, { from: unknown; to: unknown }>;
  if (parts.some((f) => diff[f]?.from === null)) {
    return new DomainError("not_revertible", `config change ${change.id} was the first save`, [
      "there was no routing before it to go back to: edit the routing instead",
    ]);
  }
  const moved = parts.filter(
    (f) =>
      !current || JSON.stringify(current[f as keyof RoutingFields]) !== JSON.stringify(diff[f]?.to),
  );
  if (moved.length > 0) {
    return new DomainError(
      "not_revertible",
      `${moved.join(", ")} changed since config change ${change.id}, outside the change log`,
      ["edit the routing directly"],
    );
  }
  return null;
}

/** Whether `logged` holds this change's own revert and the config still shows its result. */
function revertedEarlier(
  change: ConfigChange,
  current: RoutingConfig,
  logged: ConfigChange[],
): boolean {
  const diff = change.diff as Record<string, { from: unknown; to: unknown }>;
  const parts = Object.keys(diff);
  const own = logged.some(
    (c) =>
      c.reason === revertReason(change.id) && c.actor === "andy" && c.createdAt >= change.createdAt,
  );
  return (
    own &&
    parts.every(
      (f) => JSON.stringify(current[f as keyof RoutingFields]) === JSON.stringify(diff[f]?.from),
    )
  );
}
