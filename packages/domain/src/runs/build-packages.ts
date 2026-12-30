// Part of the run service (AI-1437, ADR-0707): the npm packages a build stopped for.
import { PACKAGE_LIMITS, type PlanPackage, type Run } from "@andy/contracts";
import { isPackagesRefusal } from "../failure-cause";

/** The package job's time limit: extra minutes on a build's deadline when it runs. */
export const PACKAGE_JOB_MINUTES = 10;

/** When a start at `now` must have reported by, the package job's time included. */
export function startDeadline(now: Date, minutes: number, packages: readonly unknown[]): string {
  const extra = packages.length > 0 ? PACKAGE_JOB_MINUTES : 0;
  return new Date(now.getTime() + (minutes + extra) * 60_000).toISOString();
}

type Stopped = Pick<Run, "plan" | "neededPackages" | "packages">;

/**
 * The packages the next build of a stopped one gets: what it already had plus what it stopped for,
 * placed as its plan says. `refused`: why the platform won't add them, in words for the ticket.
 */
export function packagesToAdd(run: Stopped): { packages: PlanPackage[] } | { refused: string } {
  const planned = new Map((run.plan?.packages ?? []).map((p) => [p.name, p]));
  const unplaced = run.neededPackages.filter((name) => !planned.has(name));
  if (unplaced.length > 0) {
    return {
      refused: `its plan doesn't say where ${unplaced.join(", ")} goes and why, so the platform can't add it`,
    };
  }
  const had = new Set(run.packages.map((p) => p.name));
  const again = run.neededPackages.filter((name) => had.has(name));
  if (again.length > 0) {
    return { refused: `the platform already added ${again.join(", ")} for this build` };
  }
  const packages = [...run.packages, ...run.neededPackages.flatMap((n) => planned.get(n) ?? [])];
  if (packages.length > PACKAGE_LIMITS.maxPackages) {
    return {
      refused: `that makes ${packages.length} packages for one ticket and the cap is ${PACKAGE_LIMITS.maxPackages}: split the ticket`,
    };
  }
  return { packages };
}

/**
 * The packages a build start gets, from the ticket's latest build: a stopped build's request, or
 * what a failed one had. None after a merge (they are on the default branch), and none after the
 * package job refused them: that start asks afresh, so a bad name can't fail every start.
 */
export function packagesForStart(
  latest: (Stopped & Pick<Run, "outcome" | "error">) | undefined,
): PlanPackage[] {
  const merged = latest?.outcome === "merged_clean" || latest?.outcome === "reworked";
  if (!latest || merged || isPackagesRefusal(latest)) return [];
  if (latest.neededPackages.length === 0) return latest.packages;
  const next = packagesToAdd(latest);
  return "packages" in next ? next.packages : latest.packages;
}

const manifestOf = (p: PlanPackage) =>
  p.workspace === "." ? "package.json" : `${p.workspace}/package.json`;

/**
 * The packages the build's PR adds, for its merge card: those whose `package.json` the change
 * touches. One already on the default branch when the package job ran changed nothing.
 */
export function newPackagesOf(run: Pick<Run, "packages" | "toolingFiles">): PlanPackage[] {
  return run.packages.filter((p) => run.toolingFiles.includes(manifestOf(p)));
}
