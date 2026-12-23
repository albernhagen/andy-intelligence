import type {
  BaselineRepoStatus,
  BaselineRollout,
  CatchUpView,
  ProjectBaselineStatus,
  RolloutProject,
  RolloutState,
} from "@andy/contracts";
import { updateFailureNote } from "./update-retry";

/**
 * Platform files rollouts (AI-1057): each managed project's platform files read, grouped by the
 * change it is about, so one row per change shows where every project stands. Pure: the API reads
 * the projects (readable ones only) and this groups them. Nothing is stored (ADR-0204).
 */

/** One project's read, or why there is none (a failed read, past the project cap). */
export interface RolloutInput {
  projectId: string;
  name: string;
  /** Null when the project wasn't read; `error` says why. */
  status: ProjectBaselineStatus | null;
  error: string | null;
}

/** Worse first: a project with repos in several states shows the worst. */
const RANK: Record<RolloutState, number> = {
  failed: 3,
  not_checked: 2,
  in_progress: 1,
  applied: 0,
};

const NOTE_MAX = 600;
const DRIFT_PATHS_SHOWN = 3;

interface RepoState {
  state: RolloutState;
  note: string | null;
  prUrl: string | null;
}

/** One repo's place in the latest version's rollout; null for the platform source repo. */
function repoState(r: BaselineRepoStatus): RepoState | null {
  if (r.state !== "read") {
    if (r.state === "source") return null;
    const note =
      r.state === "skipped"
        ? `${r.repo}: not checked: ${r.error ?? "over the repo cap"}`
        : `${r.repo}: couldn't read it: ${r.error ?? "unknown error"}`;
    return { state: "not_checked", note, prUrl: null };
  }
  if (r.upToDate) return { state: "applied", note: null, prUrl: null };
  if (r.openPr?.current) return { state: "in_progress", note: null, prUrl: r.openPr.url };
  // AI-1059: an automatic update that couldn't open, with its cause; a queued retry is on its way.
  if (r.updateFailure)
    return {
      state: r.updateFailure.retryAt ? "in_progress" : "failed",
      note: `${r.repo}: ${updateFailureNote(r.updateFailure)}`,
      prUrl: null,
    };
  const paths = r.drift.slice(0, DRIFT_PATHS_SHOWN).map((d) => d.path);
  const more = r.drift.length > paths.length ? ` and ${r.drift.length - paths.length} more` : "";
  const why =
    r.appFixable === 0
      ? "the App can't write them, so they need the CLI"
      : r.openPr
        ? `PR #${r.openPr.number} is open but doesn't hold this version`
        : "no update PR is open for this version";
  return {
    state: "failed",
    note: `${r.repo}: ${r.drift.length} ${r.drift.length === 1 ? "file differs" : "files differ"} (${paths.join(", ")}${more}); ${why}`,
    prUrl: null,
  };
}

/** The worst of a project's repo states, with every note that explains it. */
function worst(states: RepoState[]): RepoState {
  const top = states.reduce((a, b) => (RANK[b.state] > RANK[a.state] ? b : a));
  const notes = states.filter((s) => s.note !== null && RANK[s.state] > 0).map((s) => s.note);
  return {
    state: top.state,
    note: notes.length > 0 ? notes.join("; ").slice(0, NOTE_MAX) : null,
    prUrl: states.find((s) => s.prUrl)?.prUrl ?? null,
  };
}

/** A manual update's state in one project; null when it isn't part of the rollout there. */
function manualState(c: CatchUpView): Omit<RolloutProject, "projectId" | "name"> | null {
  const base = { ticketKey: c.ticketKey, prUrl: null };
  switch (c.status) {
    case "not_applicable":
    case "skipped":
      return null;
    case "done":
      return { ...base, state: "applied", note: null };
    case "unknown":
      return { ...base, state: "not_checked", note: c.note };
    case "pending":
      return { ...base, state: "in_progress", note: c.note };
    case "ticketed":
      // An ended ticket for a change that still applies: Start manual update is offered again.
      return c.canStart
        ? { ...base, state: "failed", note: c.note }
        : { ...base, state: "in_progress", note: c.note };
  }
}

const notChecked = (input: RolloutInput): RolloutProject => ({
  projectId: input.projectId,
  name: input.name,
  state: "not_checked",
  note: (input.error ?? "it couldn't be read").slice(0, NOTE_MAX),
  ticketKey: null,
  prUrl: null,
});

function counts(projects: RolloutProject[]): BaselineRollout["counts"] {
  const out = { applied: 0, in_progress: 0, failed: 0, not_checked: 0 };
  for (const p of projects) out[p.state] += 1;
  return out;
}

type ManualRollouts = Map<string, { title: string; source: string; projects: RolloutProject[] }>;

/** Adds one read project's manual update states to their rollouts. */
function addManual(manual: ManualRollouts, input: RolloutInput, catchUps: CatchUpView[]): void {
  for (const c of catchUps) {
    const entry = manual.get(c.id) ?? { title: c.title, source: c.source, projects: [] };
    manual.set(c.id, entry);
    const s = manualState(c);
    if (s) entry.projects.push({ projectId: input.projectId, name: input.name, ...s });
  }
}

/**
 * The rollouts over the projects given (the caller passes readable projects only): the latest
 * platform files version, then each manual update. A project not read is not checked in every
 * rollout, never applied. A project with no managed repo is in none.
 */
export function groupRollouts(inputs: readonly RolloutInput[]): BaselineRollout[] {
  let latest: string | null = null;
  const version: RolloutProject[] = [];
  const manual: ManualRollouts = new Map();
  /** Projects not checked in every manual update: not read, or their manual updates unreadable. */
  const noManual: RolloutInput[] = [];

  for (const input of inputs) {
    const { status } = input;
    if (!status) {
      noManual.push(input);
      version.push(notChecked(input));
      continue;
    }
    const states = status.repos.map(repoState).filter((s): s is RepoState => s !== null);
    if (states.length === 0) continue;
    for (const r of status.repos) if (r.state === "read") latest ??= r.latest;
    version.push({
      projectId: input.projectId,
      name: input.name,
      ticketKey: null,
      ...worst(states),
    });
    if (status.catchUpError !== null)
      noManual.push({
        ...input,
        error: `its manual updates couldn't be read: ${status.catchUpError}`,
      });
    addManual(manual, input, status.catchUps);
  }

  const rollouts: BaselineRollout[] = [];
  if (version.length > 0)
    rollouts.push({
      kind: "version",
      key: latest ?? "unknown",
      title: latest ? `Platform files at ${latest.slice(0, 7)}` : "Platform files at main",
      projects: version,
      counts: counts(version),
    });
  for (const [id, entry] of manual) {
    const projects = [...entry.projects, ...noManual.map(notChecked)];
    if (projects.length === 0) continue;
    rollouts.push({
      kind: "manual_update",
      key: id,
      title: `Manual update: ${entry.title} (from ${entry.source})`,
      projects,
      counts: counts(projects),
    });
  }
  return rollouts;
}
