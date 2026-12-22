import {
  ConfigChange,
  configChangeId,
  notFound,
  WorkTrackerError,
  type BaselineConfig,
  type BaselineConfigItem,
  type BaselineConfigStore,
  type BaselineConfigView,
  type BaselineItemGroup,
  type BaselineItemState,
  type ConfigChangeLog,
  type EventActor,
  type SetBaselineItemRequest,
  type WorkTracker,
} from "@andy/contracts";
import {
  BASELINE_SECURITY_FLOOR,
  BASELINE_WORKFLOW_CHECKS,
  baselinePaths,
  resolveBaseline,
  setBaselineItem,
  setBaselineRequiredChecks,
  setBaselineRule,
  setCatchUpSkip,
  type BaselineManifestView,
} from "./baseline-config";
import { CONFIG_CHANGE_NOT_RECORDED, changeActor, revertReason } from "./config-changes";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";

/**
 * The baseline settings screen and MCP (AI-586, ADR-0217): reads a project's config as rows, and
 * sets one item or catch-up skip through the domain setters (owner only, floor locked, reason
 * required). Every write that changes something is a ConfigChange (entity `baseline`) in the
 * project's Settings changes, reverted through `revert`.
 */

export const BASELINE_ENTITY = "baseline";

/** What the platform files offer to configure: from the manifest, the rulesets and catch-up.json. */
export interface BaselineCatalog {
  manifest: BaselineManifestView;
  /** Ruleset rules as `<ruleset name>/<rule type>`. */
  rules: readonly string[];
  catchUps: readonly { id: string; title: string }[];
  /** AI-795: every required check context in `ruleset-main.json`; a project check can't reuse one. */
  platformChecks: readonly string[];
}

/**
 * One side of a logged change: an item's state and reason, a catch-up's skip reason, or (key
 * `checks:required`, AI-795) the project's required checks list.
 */
interface ItemValue {
  state: BaselineItemState;
  reason: string | null;
  keptAtVersion: string | null;
}
type Value = ItemValue | string | string[] | null;
type Diff = Record<string, { from: Value; to: Value }>;

/** The ConfigChange key of the project's required checks list (AI-795). */
export const REQUIRED_CHECKS_KEY = "checks:required";

const FOLLOW: ItemValue = { state: "follow", reason: null, keptAtVersion: null };

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "baseline-config", ...fields }));
}

function groupOf(path: string, lines: Set<string>): BaselineItemGroup {
  if (lines.has(path)) return "lines";
  if (path.startsWith(".github/workflows/")) return "workflow";
  if (path.startsWith(".claude/")) return "agent";
  return "file";
}

function itemValue(config: BaselineConfig | null, key: string): Value {
  const [kind, id] = splitKey(key);
  if (kind === "checks") return [...(config?.requiredChecks ?? [])];
  if (kind === "catchUp") return config?.catchUpSkips[id]?.reason ?? null;
  const s = config?.[kind === "item" ? "items" : "rules"][id];
  if (!s || s.state === "follow") return FOLLOW;
  return { state: s.state, reason: s.reason, keptAtVersion: s.keptAtVersion };
}

function splitKey(key: string): ["item" | "rule" | "catchUp" | "checks", string] {
  const at = key.indexOf(":");
  const kind = key.slice(0, at);
  if (kind !== "item" && kind !== "rule" && kind !== "catchUp" && kind !== "checks") {
    throw new DomainError("not_revertible", `unknown platform files change key ${key}`);
  }
  return [kind, key.slice(at + 1)];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class BaselineConfigService {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly store: BaselineConfigStore,
    private readonly catalog: BaselineCatalog,
    private readonly changes: ConfigChangeLog | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newChangeId: () => string = () => configChangeId(),
  ) {}

  /** The project's config as rows: every configurable item, followed or not. */
  async read(projectId: string): Promise<BaselineConfigView> {
    await this.requireProject(projectId);
    return this.view(projectId, await this.store.get(projectId));
  }

  /** Sets one path's or rule's state (owner only). A write that changes nothing logs nothing. */
  async setItem(
    projectId: string,
    input: SetBaselineItemRequest,
    actor: EventActor,
    reason?: string,
  ): Promise<BaselineConfigView> {
    requireCan(actor, "change_baseline_config", projectId);
    await this.requireProject(projectId);
    const key = `${input.kind === "path" ? "item" : "rule"}:${input.id}`;
    return this.write(projectId, key, actor, reason, (config, change) => {
      const set = {
        state: input.state,
        reason: input.reason ?? null,
        keptAtVersion: input.keptAtVersion ?? null,
      };
      return input.kind === "path"
        ? setBaselineItem(projectId, config, this.catalog.manifest, input.id, set, change)
        : setBaselineRule(projectId, config, this.catalog.rules, input.id, set, change);
    });
  }

  /** Skips a catch-up here with a reason, or (null) stops skipping it (owner only). */
  async setCatchUpSkip(
    projectId: string,
    catchUpId: string,
    skipReason: string | null,
    actor: EventActor,
    reason?: string,
  ): Promise<BaselineConfigView> {
    requireCan(actor, "change_baseline_config", projectId);
    await this.requireProject(projectId);
    const known = this.catalog.catchUps.map((c) => c.id);
    return this.write(projectId, `catchUp:${catchUpId}`, actor, reason, (config, change) =>
      setCatchUpSkip(projectId, config, known, catchUpId, skipReason, change),
    );
  }

  /**
   * AI-795: sets the project's own required checks (jobs from its `ci-project.yml`), the whole
   * list; empty clears it (owner only). The main ruleset requires them after the platform's.
   */
  async setRequiredChecks(
    projectId: string,
    checks: readonly string[],
    actor: EventActor,
    reason?: string,
  ): Promise<BaselineConfigView> {
    requireCan(actor, "change_baseline_config", projectId);
    await this.requireProject(projectId);
    return this.write(projectId, REQUIRED_CHECKS_KEY, actor, reason, (config, change) =>
      setBaselineRequiredChecks(projectId, config, this.catalog.platformChecks, checks, change),
    );
  }

  /**
   * Undoes a logged baseline change: its keys back to their `from` values, logged as a new change,
   * then marks it reverted. Refused when a key no longer holds its `to` value.
   */
  async revert(
    change: ConfigChange,
    actor: EventActor,
  ): Promise<{ reverted: ConfigChange; view: BaselineConfigView }> {
    const projectId = change.projectId;
    if (change.entity !== BASELINE_ENTITY || !projectId) throw notFound("config change", change.id);
    requireCan(actor, "change_baseline_config", projectId);
    if (change.status !== "applied") {
      throw new DomainError("not_revertible", `config change ${change.id} is ${change.status}`, [
        "only an applied change can be reverted",
      ]);
    }
    const diff = change.diff as Diff;
    const current = await this.store.get(projectId);
    // A key already back at `from` was reverted by an earlier try whose mark failed: just mark.
    const pending = Object.entries(diff).filter(
      ([key, value]) => !same(itemValue(current, key), value.from),
    );
    for (const [key, value] of pending) {
      if (!same(itemValue(current, key), value.to)) {
        throw new DomainError("not_revertible", `${splitKey(key)[1]} changed since`, [
          "change the item directly",
        ]);
      }
    }
    let view: BaselineConfigView | null = null;
    for (const [key, value] of pending) {
      const [kind, id] = splitKey(key);
      if (kind === "checks") {
        view = await this.setRequiredChecks(
          projectId,
          Array.isArray(value.from) ? value.from : [],
          actor,
          revertReason(change.id),
        );
      } else if (kind === "catchUp") {
        view = await this.setCatchUpSkip(
          projectId,
          id,
          (value.from as string | null) ?? null,
          actor,
          revertReason(change.id),
        );
      } else {
        const from = (value.from as ItemValue | null) ?? FOLLOW;
        view = await this.setItem(
          projectId,
          { kind: kind === "item" ? "path" : "rule", id, ...from },
          actor,
          revertReason(change.id),
        );
      }
    }
    const reverted = await this.mark(change, actor);
    return { reverted, view: view ?? (await this.read(projectId)) };
  }

  private async write(
    projectId: string,
    key: string,
    actor: EventActor,
    reason: string | undefined,
    apply: (
      config: BaselineConfig | null,
      change: { actor: EventActor; now: Date },
    ) => BaselineConfig,
  ): Promise<BaselineConfigView> {
    const current = await this.store.get(projectId);
    const next = apply(current, { actor, now: this.now() });
    const from = itemValue(current, key);
    const to = itemValue(next, key);
    if (same(from, to)) return this.view(projectId, current);
    const stored = await this.store.put(next, current?.updatedAt ?? null);
    await this.record(projectId, { [key]: { from, to } }, actor, reason);
    return this.view(projectId, stored);
  }

  /** Appends the change; the write is stored, so a failure logs the alerting ERROR and goes on. */
  private async record(projectId: string, diff: Diff, actor: EventActor, reason?: string) {
    if (!this.changes) return;
    const at = this.now().toISOString();
    const id = this.newChangeId();
    try {
      await this.changes.append(
        ConfigChange.parse({
          id,
          entity: BASELINE_ENTITY,
          entityId: projectId,
          projectId,
          diff,
          actor: changeActor(actor),
          reason: reason?.trim() ?? "",
          status: "applied",
          createdAt: at,
          appliedAt: at,
        }),
      );
      log("INFO", "platform files configuration changed", {
        projectId,
        configChangeId: id,
        keys: Object.keys(diff),
      });
    } catch (err) {
      log("ERROR", CONFIG_CHANGE_NOT_RECORDED, {
        projectId,
        configChangeId: id,
        diff,
        error: String(err),
      });
    }
  }

  private async mark(change: ConfigChange, by: EventActor): Promise<ConfigChange> {
    if (!this.changes) throw new DomainError("not_revertible", "the change log isn't configured");
    try {
      return await this.changes.markReverted(change.id, by, this.now().toISOString());
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        throw new DomainError("not_revertible", `config change ${change.id} is already reverted`);
      }
      throw err;
    }
  }

  private async requireProject(projectId: string) {
    if (!(await this.tracker.getProject(projectId))) throw notFound("project", projectId);
  }

  private view(projectId: string, config: BaselineConfig | null): BaselineConfigView {
    const { manifest, rules, catchUps } = this.catalog;
    const resolved = resolveBaseline(manifest, config);
    const lines = new Set((manifest.lines ?? []).map((l) => l.path));
    const floorPaths = new Set<string>(BASELINE_SECURITY_FLOOR.paths);
    const floorRules = new Set<string>(BASELINE_SECURITY_FLOOR.rules);
    const row = (
      kind: "path" | "rule",
      id: string,
      floor: boolean,
      stored: BaselineConfig["items"][string] | undefined,
    ): BaselineConfigItem => {
      const deviates = !floor && stored && stored.state !== "follow";
      return {
        kind,
        id,
        group: kind === "rule" ? "rule" : groupOf(id, lines),
        state: deviates ? stored.state : "follow",
        reason: deviates ? stored.reason : null,
        floor,
        keptAtVersion: deviates ? stored.keptAtVersion : null,
        checks: kind === "path" ? [...(BASELINE_WORKFLOW_CHECKS[id] ?? [])] : [],
        updatedAt: deviates ? stored.updatedAt : null,
      };
    };
    const items = [
      ...baselinePaths(manifest).map((p) => row("path", p, floorPaths.has(p), config?.items[p])),
      ...rules.map((r) => row("rule", r, floorRules.has(r), config?.rules[r])),
    ];
    return {
      projectId,
      updatedAt: config?.updatedAt ?? null,
      autoUpdatePausedUntil: config?.autoUpdatePausedUntil ?? null,
      items,
      catchUps: catchUps.map((c) => {
        const skip = config?.catchUpSkips[c.id];
        return {
          id: c.id,
          title: c.title,
          skipReason: skip?.reason ?? null,
          updatedAt: skip?.updatedAt ?? null,
        };
      }),
      deviations: items.filter((i) => i.state !== "follow").length,
      floorIgnored: resolved.floorIgnored,
      stale: resolved.stale,
      requiredChecks: resolved.addedChecks,
      platformChecks: [...this.catalog.platformChecks],
    };
  }
}
