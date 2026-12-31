import { Run, type RunStatus } from "../entities";
import { NewRun, type RunPatch } from "./run-store";
import { WorkTrackerError } from "./work-tracker";

/**
 * Pure helpers shared by every RunStore adapter, so they build and change runs the same way.
 * Adapters own only storage and atomicity.
 */

export function buildRun(input: NewRun, id: string, now: Date): Run {
  const p = NewRun.parse(input);
  return Run.parse({
    ...p,
    id,
    status: "queued",
    startedAt: null,
    endedAt: null,
    tokensIn: null,
    tokensOut: null,
    costUsd: null,
    costIsEstimate: false,
    quotaSnapshot: null,
    links: {},
    outcome: null,
    wouldAutoMerge: null,
    createdAt: now.toISOString(),
  });
}

/**
 * The patched run, or `conflict` when its status isn't one of `from`, or when the patch sets a
 * plan decision on a run that already has one, repeats its merge attempt on a head, or restarts a
 * run's queued job a second time (so racing writers can't both win).
 */
export function applyRunPatch(current: Run, patch: RunPatch, from: readonly RunStatus[]): Run {
  if (!from.includes(current.status)) {
    throw new WorkTrackerError(
      "conflict",
      `run ${current.id} is ${current.status}, expected ${from.join(" or ")}`,
    );
  }
  if (patch.mergeAttemptedSha != null && current.mergeAttemptedSha === patch.mergeAttemptedSha) {
    throw new WorkTrackerError("conflict", `run ${current.id} already tried to merge this head`);
  }
  if (patch.runnerRestart != null && current.runnerRestart !== null) {
    throw new WorkTrackerError("conflict", `run ${current.id} already had its queued job replaced`);
  }
  // Not RunPatch.parse: its defaulted fields would turn "absent" into null and wipe values.
  const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  return Run.parse({ ...current, ...set });
}

/** Newest first, by creation time. */
export function newestFirst(a: Run, b: Run): number {
  return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
}
