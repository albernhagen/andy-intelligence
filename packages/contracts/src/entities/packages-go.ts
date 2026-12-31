import { z } from "zod";
import { PACKAGE_LIMITS, PackageWorkspace } from "./packages";

/**
 * The Go modules a build needs (AI-1474, ADR-0737): the Go side of `packages.ts` and
 * `packages-pr.ts`. A build names a module and the folder of the `go.mod` that needs it; a trusted
 * job picks the version, and one pull request adds it to that folder's `go.mod` and `go.sum`.
 */
export const GO_MODULE_LIMITS = {
  /** Modules one build may name: the same cap as npm packages. */
  maxModules: PACKAGE_LIMITS.maxPackages,
  path: 200,
  /** Each named folder's go.mod and go.sum. */
  maxFiles: PACKAGE_LIMITS.maxPackages * 2,
  goMod: 200_000,
  /** The most the code host reads back whole. */
  goSum: 1_000_000,
  /** Modules one PR may add or raise, the ones pulled in included: Andy reads the list. */
  maxChanges: 150,
} as const;

/**
 * A Go module path a public proxy can serve, nothing else: a host name with a dot, then path
 * parts. No version, `...` pattern, flag or URL, and never `go` or `toolchain`, which `go get`
 * would read as the Go version.
 */
export const GoModulePath = z
  .string()
  .max(GO_MODULE_LIMITS.path)
  .regex(
    /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/,
    "a Go module path, no version",
  );

/** A version as Go writes it: `v1.2.3`, a pre-release, or `+incompatible`. */
const GO_VERSION = /^v\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z.-]+)?(\+incompatible)?$/;
/** Go's name for a commit nobody tagged (`v0.0.0-20230101000000-abcdefabcdef`). */
const UNTAGGED = /^v\d+\.(0\.0-|\d+\.\d+-([^+]*\.)?0\.)\d{14}-[A-Za-z0-9]+(\+incompatible)?$/;

export const TaggedGoVersion = z
  .string()
  .max(100)
  .regex(GO_VERSION, "one Go version")
  .refine((v) => !UNTAGGED.test(v), "a tagged version, not a commit");

/** A module a build stopped for: `dir` is the folder of the go.mod that needs it, `.` the root. */
export const GoModuleNeed = z.strictObject({ module: GoModulePath, dir: PackageWorkspace });
export type GoModuleNeed = z.infer<typeof GoModuleNeed>;

export const GoModuleNeeds = z.array(GoModuleNeed).max(GO_MODULE_LIMITS.maxModules);

/** A module the PR adds, at the version the trusted job picked. */
export const AddedGoModule = GoModuleNeed.extend({ version: TaggedGoVersion });
export type AddedGoModule = z.infer<typeof AddedGoModule>;

const fileNamed = (name: "go.mod" | "go.sum", max: number) =>
  z.strictObject({
    path: z
      .string()
      .max(PACKAGE_LIMITS.workspace + 1 + name.length)
      .refine(
        (p) =>
          p === name ||
          (p.endsWith(`/${name}`) &&
            PackageWorkspace.safeParse(p.slice(0, -(name.length + 1))).success),
        `a folder's ${name}`,
      ),
    content: z.string().min(1).max(max),
  });

/** A changed file: a folder's go.mod or go.sum. */
const GoModuleFile = z.union([
  fileNamed("go.mod", GO_MODULE_LIMITS.goMod),
  fileNamed("go.sum", GO_MODULE_LIMITS.goSum),
]);
export type GoModuleFile = z.infer<typeof GoModuleFile>;

/** The other file of a folder's pair. */
const pairOf = (path: string) =>
  path.endsWith(".mod") ? path.replace(/\.mod$/, ".sum") : path.replace(/\.sum$/, ".mod");

/** Both files of each folder, each once. */
export const GoModuleFiles = z
  .array(GoModuleFile)
  .min(2)
  .max(GO_MODULE_LIMITS.maxFiles)
  .refine((fs) => new Set(fs.map((f) => f.path)).size === fs.length, "each file once")
  .refine(
    (fs) => fs.every((f) => fs.some((g) => g.path === pairOf(f.path))),
    "a folder's go.mod and go.sum go together",
  );
