import { createHash } from "node:crypto";
import type {
  BaselineConfig,
  BaselineDeviation,
  BaselineDrift,
  BaselineRecord,
  BaselineRepoStatus,
  CodeHost,
  Project,
} from "@andy/contracts";
import {
  CODEOWNERS_PATHS,
  appPrBody,
  baselineBranch,
  baselineMerger,
  baselineOwnerFiles,
  codeownersGlobs,
  type BaselineMerger,
  type BaselineOverrides,
  type ResolvedBaseline,
} from "@andy/domain";
import {
  BASELINE_CLI,
  baselineRecord,
  deployFlags,
  type Manifest,
  type Rendered,
} from "../../../../platform/baseline/files.mjs";
import { workflowCheckNames } from "../../../../platform/baseline/extensions.mjs";
import {
  HELD_BY_APP,
  RECORD_PATH,
  type BaselinePlan,
} from "../../../../platform/baseline/plan.mjs";
import { platformFilesSettings, type PlatformFilesKind } from "./platform-files-settings";
import { BASELINE_REF, BASELINE_SOURCE } from "./registration";

/**
 * The pure half of the platform files drift and update PR (AI-496, ADR-0202; AI-585): what a plan
 * shows as drift, what an update PR writes and says, and the project's deviations from its
 * platform files configuration (ADR-0217). `baseline-drift.ts` reads GitHub and calls these.
 */

/**
 * The 8-hex tag an update PR's branch carries (AI-585): a hash of the overrides it writes, when
 * it writes any or the record's differ; null otherwise (the plain `baseline/update-<sha7>`).
 */
export function configTag(plan: BaselinePlan, overrides: BaselineOverrides | null): string | null {
  const recordDiffers = plan.differs.some(
    (e) => e.path === RECORD_PATH && /overrides/.test(e.note),
  );
  if (!overrides && !recordDiffers) return null;
  return createHash("sha256").update(JSON.stringify(overrides)).digest("hex").slice(0, 8);
}

/** Kept-local paths compared with the platform files' version per repo read (one source read each). */
const MAX_KEPT_COMPARES = 10;

/** What `.andy/baseline.json` says, or null when it is missing; unreadable JSON reads as nulls. */
export function parseRecord(text: string | null): BaselineRecord | null {
  if (text === null) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object") parsed = value as Record<string, unknown>;
  } catch {
    // Reported as nulls: the plan lists the record as differing.
  }
  const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 100) : null);
  return {
    version: str(parsed?.version),
    updated: str(parsed?.updated),
    deployKind: str(parsed?.deployKind),
  };
}

/** The project's own CI workflow (AI-772), where its required checks (AI-795) must come from. */
export const CI_PROJECT_PATH = ".github/workflows/ci-project.yml";

/**
 * AI-795: the project's required checks that no job in its `ci-project.yml` (from the repo's
 * files read at its tip; missing = no jobs) reports: a job's `name:`, else its ID. GitHub waits forever for a
 * required check no job reports, so each blocks every merge: shown as something to fix, while
 * apply still requires it (a gate that quietly disappears is worse).
 */
export function missingRequiredChecks(
  checks: readonly string[],
  repoFiles: ReadonlyMap<string, string | null>,
): string[] {
  if (checks.length === 0) return [];
  const ciProject = repoFiles.get(CI_PROJECT_PATH) ?? null;
  const names = ciProject === null ? new Set<string>() : workflowCheckNames(ciProject);
  return checks.filter((c) => !names.has(c));
}

/**
 * The drift a baseline plan shows. Applied entries are missing paths (the App adds them),
 * differing platform-owned files are `differs` (the App overwrites them in an update PR), held ones are
 * the CLI's. A record that only names an older commit is not drift (`behind` says so); a missing
 * record or one with another deploy kind is.
 */
export function driftOf(plan: BaselinePlan, rendered: Rendered): BaselineDrift[] {
  const lines = new Set(rendered.lines.map((f) => f.path));
  const seeds = new Set(rendered.seed.map((f) => f.path));
  const drift: BaselineDrift[] = [];
  for (const e of plan.held) {
    drift.push({
      path: e.path,
      kind: e.note === "missing" ? "missing" : "differs",
      note: e.note === "missing" ? "missing" : "differs from the platform files",
      fixer: "cli",
    });
  }
  for (const e of plan.applied) {
    if (e.path === RECORD_PATH) {
      drift.push({ path: e.path, kind: "record", note: "no platform files record", fixer: "app" });
    } else if (lines.has(e.path)) {
      drift.push({ path: e.path, kind: "lines", note: "missing platform lines", fixer: "app" });
    } else if (seeds.has(e.path)) {
      drift.push({ path: e.path, kind: "seed", note: "starter file not added", fixer: "app" });
    } else {
      drift.push({ path: e.path, kind: "missing", note: "missing", fixer: "app" });
    }
  }
  for (const e of plan.differs) {
    if (e.path === RECORD_PATH) {
      // "records another baseline" is `behind`, not drift; another deploy kind is, and so are
      // overrides that no longer match the project's platform files configuration (AI-585).
      if (/deploy kind/.test(e.note)) {
        drift.push({
          path: e.path,
          kind: "record",
          note: "records another deploy kind",
          fixer: "app",
        });
      } else if (/overrides/.test(e.note)) {
        drift.push({
          path: e.path,
          kind: "record",
          note: "records other platform files overrides",
          fixer: "app",
        });
      }
      continue;
    }
    drift.push({
      path: e.path,
      kind: "differs",
      note: "differs from the platform files",
      fixer: "app",
    });
  }
  return drift.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The files an update PR commits: what the plan adds (missing files, lines, seeds), the managed
 * files that differ at the platform files' content, those that only pin older platform actions
 * (AI-1345, only alongside another workflow write), and the record at the new version. Never a held
 * path: the plan keeps those out, and `BaselineProposal` refuses them again.
 */
export function updateFiles(
  plan: BaselinePlan,
  rendered: Rendered,
  record: {
    source: string;
    sha: string;
    ref: string;
    date: string;
    deployKind: PlatformFilesKind;
    overrides?: BaselineOverrides | null;
  },
): { path: string; content: string }[] {
  const files = new Map<string, string>();
  for (const f of plan.files) if (f.path !== RECORD_PATH) files.set(f.path, f.content);
  const managed = new Map(rendered.managed.map((f) => [f.path, f.content]));
  for (const e of plan.differs) {
    const content = managed.get(e.path);
    if (e.path !== RECORD_PATH && content !== undefined) files.set(e.path, content);
  }
  // A missing record, or one naming another deploy kind or other overrides, is drift the App
  // fixes on its own.
  const recordDrift =
    plan.applied.some((e) => e.path === RECORD_PATH) ||
    plan.differs.some((e) => e.path === RECORD_PATH && /deploy kind|overrides/.test(e.note));
  if (files.size === 0 && !recordDrift) return [];
  // AI-1345: a file that matches but pins older action code moves when the update already
  // rewrites a workflow (so Andy merges it anyway), and its checks then run this version's
  // actions. Stale pins alone never open an update or make one Andy's to merge.
  if ([...files.keys()].some((p) => HELD_BY_APP.test(p))) {
    for (const e of plan.repin ?? []) {
      const content = managed.get(e.path);
      if (content !== undefined && !files.has(e.path)) files.set(e.path, content);
    }
  }
  files.set(RECORD_PATH, baselineRecord(record));
  return [...files].map(([path, content]) => ({ path, content }));
}

/** A rendered baseline with what it came from: the manifest and each source file's text. */
export interface RenderedAt {
  rendered: Rendered;
  manifest: Manifest;
  texts: Map<string, string>;
}

/** The manifest entry's source file for `path` in this project's render, if any. */
export function fromFor(
  manifest: Manifest,
  path: string,
  project: Pick<Project, "deployKind" | "environments">,
): string | null {
  const { deployKind, environments } = platformFilesSettings(project);
  const entry = [...manifest.managed, ...manifest.lines].find(
    (f) =>
      f.path === path &&
      (!f.deployKind || f.deployKind === deployKind) &&
      (!f.environments || f.environments === environments),
  );
  return entry?.from ?? null;
}

/**
 * The source compare view at one file: GitHub anchors each file of a compare by the SHA-256 of
 * its path.
 */
export function diffUrl(from: string, kept: string, latest: string): string {
  const anchor = createHash("sha256").update(from).digest("hex");
  return `https://github.com/${BASELINE_SOURCE}/compare/${kept}...${latest}#diff-${anchor}`;
}

/**
 * The project's off and kept-local paths, with reasons. A kept path whose platform source repo file
 * changed since `keptAtVersion` is flagged with a diff link (one source read each, at most
 * `MAX_KEPT_COMPARES`; past it, or when that version can't be read, not checked).
 */
export async function listDeviations(
  read: (from: string, ref: string) => Promise<string | null>,
  project: Pick<Project, "deployKind" | "environments">,
  at: RenderedAt,
  resolved: ResolvedBaseline,
  config: BaselineConfig | null,
  sourceSha: string,
): Promise<BaselineDeviation[]> {
  const items = config?.items ?? {};
  const kept = new Map(resolved.keptLocal.map((k) => [k.path, k.keptAtVersion]));
  let compares = 0;
  const out: BaselineDeviation[] = [];
  for (const path of resolved.notDrift) {
    const reason = items[path]?.reason ?? null;
    if (!kept.has(path)) {
      out.push({
        path,
        state: "off",
        reason,
        keptAtVersion: null,
        baselineMoved: null,
        diffUrl: null,
      });
      continue;
    }
    const keptAt = kept.get(path) ?? null;
    const from = fromFor(at.manifest, path, project);
    let moved: boolean | null = null;
    if (keptAt !== null && from !== null) {
      if (sourceSha.startsWith(keptAt)) moved = false;
      else if (compares < MAX_KEPT_COMPARES) {
        compares++;
        try {
          const then = await read(from, keptAt);
          moved = then !== at.texts.get(from);
        } catch (err) {
          console.log(
            JSON.stringify({
              severity: "WARNING",
              message: "kept version unreadable",
              component: "baseline-drift",
              path,
              keptAt,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    }
    out.push({
      path,
      state: "keep-local",
      reason,
      keptAtVersion: keptAt,
      baselineMoved: moved,
      diffUrl: moved && keptAt && from ? diffUrl(from, keptAt, sourceSha) : null,
    });
  }
  return out;
}

const OWNER_FILES_SHOWN = 5;

/**
 * AI-978 (ADR-0372): who merges the update PR about to open, for its description: the merge
 * queue's own rule (`baselineOwnerFiles`, CODEOWNERS on the default branch) over the files it
 * writes. A failed read says Andy merges it, as the queue would leave it.
 */
async function updateMerger(
  host: Pick<CodeHost, "getRepo" | "readFile">,
  project: Pick<Project, "autopilot" | "mergeMode">,
  repo: string,
  files: { path: string }[],
): Promise<{ by: BaselineMerger; files: string[] }> {
  try {
    const target = await host.getRepo(repo);
    if (!target) return { by: "owner_files", files: [] };
    const texts = await Promise.all(
      CODEOWNERS_PATHS.map((p) => host.readFile(target.fullName, p, target.defaultBranch)),
    );
    const globs = texts.flatMap((t) => (t === null ? [] : codeownersGlobs(t)));
    const changed = files.map((f) => ({ path: f.path, previousPath: null }));
    const owner = baselineOwnerFiles(changed, globs, project.autopilot);
    return { by: baselineMerger(owner, project.mergeMode), files: owner };
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "baseline update: code owners unreadable",
        component: "baseline-drift",
        repo,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { by: "owner_files", files: [] };
  }
}

/**
 * AI-978 (ADR-0372): who merges the update PR, as its description says it. Paths are shown as
 * inline code; they come from the platform files' manifest, never the repo's text.
 */
function whoMerges(merger: { by: BaselineMerger; files: string[] }): string {
  if (merger.by === "own") {
    return "It merges on its own once its checks and reviews pass: it changes no workflow or other file only Andy merges, and the project's merge mode is Merge when green.";
  }
  if (merger.by === "mode") {
    return "Andy merges it: it changes no workflow or other file only he merges, but the project's merge mode leaves merges to him.";
  }
  if (merger.files.length === 0) {
    return "Andy merges it: the App couldn't read which of its files only he merges.";
  }
  const shown = merger.files.slice(0, OWNER_FILES_SHOWN).map((f) => `\`${f.replace(/`/g, "'")}\``);
  const more =
    merger.files.length > OWNER_FILES_SHOWN
      ? ` and ${merger.files.length - OWNER_FILES_SHOWN} more`
      : "";
  return `Andy merges it, because it changes workflows or other files only he merges (${shown.join(", ")}${more}). GitHub asks for Andy's approval first: the App wrote this PR, and \`.github/**\` needs a code owner's review on any PR a code owner didn't write (agent PRs are pushed as Andy, so they skip it).`;
}

/** The update PR's description, with who merges it read from the repo (AI-978). */
export async function updatePrBody(
  host: Pick<CodeHost, "getRepo" | "readFile">,
  pr: {
    repo: string;
    sha: string;
    files: { path: string }[];
    drift: BaselineDrift[];
    deviations?: BaselineDeviation[];
    project: Pick<Project, "deployKind" | "environments" | "autopilot" | "mergeMode">;
    via: "button" | "auto";
  },
): Promise<string> {
  const { repo, sha, files, project, via } = pr;
  const merger = await updateMerger(host, project, repo, files);
  return updateBody(repo, sha, files, pr, project, via, merger);
}

/** The update PR's description: what it writes, and the one command for what it can't. */
function updateBody(
  repo: string,
  sha: string,
  files: { path: string }[],
  read: { drift: BaselineDrift[]; deviations?: BaselineDeviation[] },
  project: Pick<Project, "deployKind" | "environments">,
  via: "button" | "auto" = "button",
  merger: { by: BaselineMerger; files: string[] } = { by: "owner_files", files: [] },
): string {
  const { drift, deviations = [] } = read;
  const note = new Map(drift.map((d) => [d.path, d.note]));
  const left = drift.filter((d) => d.fixer === "cli");
  const parts = [
    `Updates this repo's copy of the platform files (the workflows, check configs and agent settings andy-intelligence keeps the same in every repo it manages) to \`${BASELINE_SOURCE}\` at \`${sha.slice(0, 7)}\` (\`${BASELINE_REF}\`). Opened by the andy-intelligence GitHub App ${via === "auto" ? "on its own because the platform files changed" : "from the project's settings"}. Files the platform owns, workflows included, are replaced with the new version; starter files are only added, never changed. ${whoMerges(merger)} If this PR renames required checks, the App already set the repo to require the new names, so this PR can pass and other PRs wait for it; the rest of the repo's settings follow the merge.`,
    `### Written (${files.length})`,
    files
      .map(
        (f) =>
          `- \`${f.path}\`: ${f.path === RECORD_PATH ? "records this version" : (note.get(f.path) ?? "updated")}`,
      )
      .join("\n"),
  ];
  if (deviations.length > 0) {
    // Reasons are Andy's text: shown as inline code so markdown and mentions never render.
    const reason = (r: string | null) =>
      r ? ` (\`${r.replace(/[`\r\n]/g, "'").slice(0, 200)}\`)` : "";
    parts.push(
      `### Left as this project keeps them (${deviations.length})`,
      "The project's platform files configuration turns these off or keeps its own version (ADR-0217): not written, not counted as out of date.",
      deviations
        .map(
          (d) =>
            `- \`${d.path}\`: ${d.state === "off" ? "off" : "kept local"}${reason(d.reason)}${d.baselineMoved ? `; the platform files changed since it was kept ([diff](${d.diffUrl}))` : ""}`,
        )
        .join("\n"),
    );
  }
  if (left.length > 0) {
    parts.push(
      `### Left for you (${left.length})`,
      "The App can't write these. With your `gh` login, this opens a PR with every platform file at this version:",
      "```bash",
      `${BASELINE_CLI} files ${repo} --ref ${sha}${deployFlags(platformFilesSettings(project))}`,
      "```",
      left.map((d) => `- \`${d.path}\`: ${d.note}`).join("\n"),
    );
  }
  const body = appPrBody(
    {
      whatChanged: `This repo moves to the andy-intelligence platform files at ${sha.slice(0, 7)}: shared checks, workflows and agent settings.`,
      howItWorks:
        "The App overwrote platform-owned files that differ from the platform files and added missing ones; starter files are only added, never changed.",
      risks:
        "Changed workflows and required checks can block this repo's merges until they pass. Local edits to platform-owned files are overwritten unless the project's platform files configuration keeps them.",
      howVerified: `Every file is copied unchanged from the platform files at \`${sha.slice(0, 7)}\`, where its own checks passed. This repo's checks run on this PR with the new workflows.`,
    },
    parts.join("\n\n"),
  );
  return `${body}\n`;
}

/**
 * AI-695: sets a read repo's `openPr`, for the settings page's and MCP's link: its update PR for
 * `latest` (`current`), else its newest open `baseline/*` PR. A failed list leaves it null.
 */
export async function addOpenPr(
  host: Pick<CodeHost, "listOpenPullRequests">,
  status: BaselineRepoStatus,
): Promise<void> {
  if (status.state !== "read") return;
  try {
    const open = (await host.listOpenPullRequests(status.repo, "baseline/")) ?? [];
    // Current: the update PR at the commit this read compared with, so merging it clears the
    // drift. Prefer it over a newer registration PR; else the newest open one.
    const isCurrent = (branch: string) => {
      const b = baselineBranch(branch);
      return b?.kind === "update" && b.sha7 === status.latest.slice(0, 7);
    };
    const pr = open.find((p) => isCurrent(p.branch)) ?? open[0];
    const current = pr ? isCurrent(pr.branch) : false;
    status.openPr = pr ? { number: pr.number, url: pr.url, current } : null;
  } catch {
    status.openPr = null;
  }
}

/** Where an automatic run starts among `count` repos: from the source commit, so runs differ. */
export function autoUpdateStart(sha: string, count: number): number {
  const n = Number.parseInt(sha.slice(0, 8), 16);
  return count > 0 && Number.isFinite(n) ? n % count : 0;
}
