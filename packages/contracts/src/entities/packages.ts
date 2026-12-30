import { z } from "zod";
import { CheckCommand } from "./check-commands";

/**
 * Packages a build asks for (AI-386; AI-1437, ADR-0707). Untrusted agent output: every field
 * capped (ADR-0028), and shaped so the trusted package job can only reach the registry.
 */
export const PACKAGE_LIMITS = {
  /** Packages one ticket's builds may add. */
  maxPackages: 5,
  /** npm's own limit on a package name. */
  name: 214,
  workspace: 300,
  why: 500,
} as const;

/**
 * An npm package name, nothing else (AI-386): no version, range, tag, URL, `git:`, `file:` or
 * `npm:` alias, so the trusted install step picks the version (its 7-day cooldown) and a plan
 * can't point it at anything but the registry. Lowercase, optionally scoped.
 */
export const PackageName = z
  .string()
  .max(PACKAGE_LIMITS.name)
  .regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, "an npm package name, no version");

/**
 * Where a package goes: a repo-relative directory holding a `package.json`, `.` for the root.
 * No `..`, no absolute path, no leading `./`, no trailing slash.
 */
export const PackageWorkspace = z
  .string()
  .max(PACKAGE_LIMITS.workspace)
  .regex(
    /^(\.|[A-Za-z0-9_@][A-Za-z0-9._@-]*(\/[A-Za-z0-9_@][A-Za-z0-9._@-]*)*)$/,
    "a repo-relative directory, or . for the root",
  )
  .refine((w) => !w.split("/").includes(".."), "no .. segments");

/** Script names a package manager runs on its own: a build never gets to propose one. */
const LIFECYCLE_SCRIPT =
  /^((pre|post)?(install|uninstall|prepare|publish|pack|version)|(pre|post)(test|start|stop|restart)|prepublish|dependencies)$/;

/**
 * A `package.json` script that goes with a package (AI-1437), e.g. `e2e`: `playwright test`. The
 * command follows the check-command rules (no shell syntax). The package job adds it only when the
 * name is free, so a build never changes what an existing script runs.
 */
export const PackageScript = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9:_-]{0,49}$/, "a script name: lowercase letters, digits, : _ or -")
    .refine((n) => !LIFECYCLE_SCRIPT.test(n), "not a script the package manager runs on its own"),
  command: CheckCommand,
});
export type PackageScript = z.infer<typeof PackageScript>;

/**
 * A package a build needs (AI-386; AI-1437, ADR-0707). The platform's trusted package job adds it
 * outside the sandbox with install scripts off; Andy sees it, with `why`, on the PR he merges.
 */
export const PlanPackage = z.strictObject({
  name: PackageName,
  kind: z.enum(["runtime", "dev"]),
  workspace: PackageWorkspace,
  why: z.string().trim().min(1).max(PACKAGE_LIMITS.why),
  /** Null, or absent on results before AI-1437: the package comes with no script. */
  script: PackageScript.nullable().default(null),
});
export type PlanPackage = z.infer<typeof PlanPackage>;

export const PlanPackages = z
  .array(PlanPackage)
  .max(PACKAGE_LIMITS.maxPackages)
  .refine((ps) => new Set(ps.map((p) => p.name)).size === ps.length, "each package once");

/** Fields on Run (AI-1437). Defaults cover older runs. */
export const runPackageFields = {
  /**
   * The packages the package job adds before this build's agent starts, from the build that
   * stopped for them. Untrusted agent text in `why`.
   */
  packages: PlanPackages.default([]),
};
