import { z } from "zod";
import { ProposedPullRequest } from "./code-host";
import {
  PACKAGE_LIMITS,
  PackageName,
  PackageScriptCommand,
  PackageScriptName,
  PackageWorkspace,
} from "./packages";
import { AddedGoModule, GO_MODULE_LIMITS, GoModuleFiles, GoModuleNeeds } from "./packages-go";

/**
 * The packages PR (AI-1435, ADR-0706): when a build stops for npm packages its repo lacks, a
 * trusted job resolves them and the control plane opens one pull request that adds them. The same
 * for the Go modules a build needs (AI-1474, `packages-go.ts`).
 */
export const PACKAGES_PR_LIMITS = {
  /** Each named workspace's package.json, and the lockfile. */
  maxFiles: PACKAGE_LIMITS.maxPackages + 1,
  manifest: 200_000,
  lockfile: 4_000_000,
  note: 300,
  /** Requests one ticket's builds may make; past it the ticket goes to Needs-you. */
  perTicket: 3,
} as const;

/** The lockfile a packages PR changes, at the repo's root. */
export const PACKAGES_LOCKFILE = "pnpm-lock.yaml";

/**
 * The branch prefix of a packages PR; the rest is its run id without hyphens (never a ticket key).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const PACKAGES_BRANCH_PREFIX = "packages/";

/**
 * The prefix when the PR also adds a script (AI-1455, ADR-0732): only Andy merges those.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const PACKAGES_SCRIPT_BRANCH_PREFIX = "packages/scripts/";
const PACKAGES_BRANCH = /^packages\/(scripts\/)?[a-z0-9]{1,60}$/;

/** One exact version: no range, tag, URL, `git:`, `file:`, `workspace:` or alias. */
export const ExactVersion = z
  .string()
  .max(100)
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, "one exact version");

const ManifestPath = z
  .string()
  .max(PACKAGE_LIMITS.workspace + "/package.json".length)
  .refine(
    (p) =>
      p === "package.json" ||
      (p.endsWith("/package.json") &&
        PackageWorkspace.safeParse(p.slice(0, -"/package.json".length)).success),
    "a workspace's package.json",
  );

/** A changed file: the root lockfile, or a workspace's package.json. */
export const PackagesFile = z.union([
  z.strictObject({
    path: z.literal(PACKAGES_LOCKFILE),
    content: z.string().min(1).max(PACKAGES_PR_LIMITS.lockfile),
  }),
  z.strictObject({
    path: ManifestPath,
    content: z.string().min(1).max(PACKAGES_PR_LIMITS.manifest),
  }),
]);
export type PackagesFile = z.infer<typeof PackagesFile>;

const PackagesFiles = z
  .array(PackagesFile)
  .min(2)
  .max(PACKAGES_PR_LIMITS.maxFiles)
  .refine((fs) => new Set(fs.map((f) => f.path)).size === fs.length, "each file once")
  .refine((fs) => fs.some((f) => f.path === PACKAGES_LOCKFILE), "the lockfile is missing");

const CommitSha = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * `POST /runs/{id}/packages`, from the executor before a stopped build's report: the files the
 * trusted job changed on default branch commit `baseSha`, or why it couldn't add the packages.
 * AI-1474: `goFiles` add the Go modules in `goModules`; npm files and Go files never go together.
 */
export const RunPackagesRequest = z.union([
  z.strictObject({ baseSha: CommitSha, files: PackagesFiles }),
  z.strictObject({
    baseSha: CommitSha,
    goModules: GoModuleNeeds.min(1),
    goFiles: GoModuleFiles,
  }),
  z.strictObject({ error: z.string().trim().min(1).max(1000) }),
]);
export type RunPackagesRequest = z.infer<typeof RunPackagesRequest>;

/** Whether the packages PR opened. A refusal is an answer too: the ticket says why. */
export const RunPackagesResponse = z.object({ opened: z.boolean() });
export type RunPackagesResponse = z.infer<typeof RunPackagesResponse>;

/** The packages PR as the code host opens it: one commit on `baseSha`, never on a later tip. */
export const PackagesProposal = z.strictObject({
  branch: z.string().regex(PACKAGES_BRANCH),
  baseSha: CommitSha,
  /** npm files, or (AI-1474) go.mod and go.sum files; never both. */
  files: z.union([PackagesFiles, GoModuleFiles]),
  message: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  body: z.string().max(60_000),
});
export type PackagesProposal = z.infer<typeof PackagesProposal>;

/** A package the PR adds, at the version the trusted job picked. */
export const AddedPackage = z.strictObject({
  name: PackageName,
  version: ExactVersion,
  kind: z.enum(["runtime", "dev"]),
  workspace: PackageWorkspace,
});
export type AddedPackage = z.infer<typeof AddedPackage>;

/** A `package.json` script the PR adds with a package (AI-1455). */
export const AddedScript = z.strictObject({
  name: PackageScriptName,
  command: PackageScriptCommand,
  workspace: PackageWorkspace,
});
export type AddedScript = z.infer<typeof AddedScript>;

/** What became of a stopped build's packages: its PR, or `note`, why there is none. */
export const PackagesRequest = z.object({
  at: z.iso.datetime(),
  pullRequest: ProposedPullRequest.pick({ number: true, url: true })
    .extend({
      /** The ticket that owns the PR (`App PR: ...`); the stopped ticket waits on it. */
      ticket: z.string().max(40),
      packages: z.array(AddedPackage).max(PACKAGE_LIMITS.maxPackages),
      /** At most one per package; absent when the PR adds none (AI-1455). */
      scripts: z.array(AddedScript).max(PACKAGE_LIMITS.maxPackages).optional(),
      /** AI-1474: the Go modules the build named; the PR itself lists what they pull in. */
      goModules: z.array(AddedGoModule).max(GO_MODULE_LIMITS.maxModules).default([]),
    })
    .nullable()
    .default(null),
  note: z.string().max(PACKAGES_PR_LIMITS.note).nullable().default(null),
});
export type PackagesRequest = z.infer<typeof PackagesRequest>;

/** AI-1435: a build run's packages PR; null when it asked for none. */
export const runPackagesFields = {
  packagesRequest: PackagesRequest.nullable().default(null),
  /** AI-1474: the Go modules a build stopped for, as `neededPackages` holds the npm ones. */
  neededGoModules: GoModuleNeeds.default([]),
};
