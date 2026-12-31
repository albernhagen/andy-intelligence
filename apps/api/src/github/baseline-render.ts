import type { BaselineConfig, CodeHost, Project } from "@andy/contracts";
import {
  baselineOverrides,
  resolveBaseline,
  type BaselineOverrides,
  type ResolvedBaseline,
} from "@andy/domain";
import { renderFiles, type Manifest } from "../../../../platform/baseline/files.mjs";
import {
  pathsToRead,
  planBaselinePr,
  type BaselinePlan,
} from "../../../../platform/baseline/plan.mjs";
import type { RenderedAt } from "./baseline-update";
import { BASELINE_REF, BASELINE_SOURCE, MAX_SOURCE_READS, MAX_TARGET_READS } from "./registration";

/**
 * The platform files at one source commit and what an update would write into a repo, one way for
 * the drift read, the update PR (`baseline-drift.ts`) and the release check of an open update PR
 * (`merge-baseline.ts`, AI-1432). The manifest and the file text are read as data, never run: the
 * renderer is the control plane's own.
 */

/** Rendered baselines kept per instance (one per source commit and deploy settings). */
const RENDER_CACHE_MAX = 10;

type RenderSettings = Pick<Project, "deployKind" | "environments">;

export class BaselineRenderer {
  private readonly rendered = new Map<string, RenderedAt>();

  constructor(private readonly host: () => Pick<CodeHost, "readFile">) {}

  /** The baseline at `sha` for the project's deploy settings; source files are read once per commit. */
  async at(project: RenderSettings, sha: string): Promise<RenderedAt> {
    const key = `${sha}:${project.deployKind}:${project.environments}`;
    const hit = this.rendered.get(key);
    if (hit) return hit;
    const read = async (path: string) => {
      const text = await this.host().readFile(BASELINE_SOURCE, path, sha);
      if (text === null) throw new Error(`${BASELINE_SOURCE}@${sha.slice(0, 7)} has no ${path}`);
      return text;
    };
    const manifest = JSON.parse(await read("platform/baseline/manifest.json")) as Manifest;
    const froms = [
      ...new Set(
        [...manifest.managed, ...manifest.lines, ...manifest.seed, ...manifest.starter].map(
          (f) => f.from,
        ),
      ),
    ];
    if (froms.length + 1 > MAX_SOURCE_READS)
      throw new Error(`the platform files name more than ${MAX_SOURCE_READS} source files`);
    const texts = await Promise.all(froms.map(read));
    const byFrom = new Map(froms.map((f, i) => [f, texts[i]]));
    // Every source read either answered or threw above; a missing one is a bug, never an empty file.
    const text = (from: string): string => {
      const t = byFrom.get(from);
      if (t === undefined) throw new Error(`no source text for ${from}`);
      return t;
    };
    const rendered = renderFiles(manifest, text, {
      sha,
      ref: BASELINE_REF,
      deployKind: project.deployKind,
      environments: project.environments,
    });
    const at: RenderedAt = { rendered, manifest, texts: byFrom as Map<string, string> };
    this.rendered.set(key, at);
    if (this.rendered.size > RENDER_CACHE_MAX) {
      const oldest = this.rendered.keys().next().value;
      if (oldest !== undefined) this.rendered.delete(oldest);
    }
    return at;
  }
}

/** What an update at a source commit would do to a repo, and the repo's files it was planned on. */
export interface UpdatePlan {
  plan: BaselinePlan;
  /** Each path the plan asked about: the repo's text, or null when it is missing. */
  have: Map<string, string | null>;
  resolved: ResolvedBaseline;
  overrides: BaselineOverrides | null;
}

/** Plans the update of `repo` at commit `tip` to the platform files `at` (source commit `sha`). */
export async function planUpdate(
  host: Pick<CodeHost, "readFile">,
  at: RenderedAt,
  to: {
    project: RenderSettings;
    config: BaselineConfig | null;
    repo: string;
    tip: string;
    sha: string;
    /** The record's `updated` date, `YYYY-MM-DD`. */
    date: string;
  },
): Promise<UpdatePlan> {
  const resolved = resolveBaseline(at.manifest, to.config);
  const overrides = baselineOverrides(resolved, to.config);
  const paths = [...new Set(pathsToRead(at.rendered))];
  if (paths.length > MAX_TARGET_READS)
    throw new Error(`the platform files read more than ${MAX_TARGET_READS} files in the repo`);
  const got = await Promise.all(paths.map((p) => host.readFile(to.repo, p, to.tip)));
  const have = new Map(paths.map((p, i) => [p, got[i] ?? null]));
  const plan = planBaselinePr(at.rendered, have, {
    source: BASELINE_SOURCE,
    sha: to.sha,
    ref: BASELINE_REF,
    date: to.date,
    deployKind: to.project.deployKind,
    environments: to.project.environments,
    // ADR-0202: the update PR writes workflows and agent settings too.
    holdWorkflows: false,
    // AI-585: off and keep-local paths are the project's: never written, never drift.
    skip: resolved.notDrift,
    overrides,
  });
  return { plan, have, resolved, overrides };
}
