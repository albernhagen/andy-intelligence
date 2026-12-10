import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Product and architecture sections (AI-738, ADR-0272). Each project's Product and Architecture
 * pages are made of fixed sections; each section is backed by one file (or one heading in a file,
 * or one folder) in the project's repo. The repo is the source of truth: the control plane only
 * reads the files and keeps when each section was last confirmed. Section text is untrusted data.
 */

export const SectionPage = z.enum(["product", "architecture"]);
export type SectionPage = z.infer<typeof SectionPage>;

export const SectionId = z.enum([
  "product.overview",
  "product.users",
  "product.goals",
  "product.features",
  "product.glossary",
  "product.questions",
  "architecture.overview",
  "architecture.components",
  "architecture.data",
  "architecture.services",
  "architecture.decisions",
  "architecture.constraints",
  "architecture.questions",
]);
export type SectionId = z.infer<typeof SectionId>;

/**
 * Where a section lives in the repo: a markdown file under `docs/` (`docs/product/users.md`), one
 * heading in one (`docs/product/brief.md#vision`, the heading's GitHub anchor) or a folder under
 * `docs/`, listed (`docs/architecture/adr/`, trailing slash). Only `docs/`, so a map can never
 * point a page at code, workflows or config; no `..`.
 */
export const SectionPath = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^(?!.*(?:^|\/)\.\.(?:\/|#|$))docs\/(?:[A-Za-z0-9._\-/]*\/|[A-Za-z0-9._\-/]+\.md(?:#[a-z0-9_-]{1,100})?)$/,
    {
      message:
        "a markdown file or folder under docs/, optionally with #heading-anchor, or a trailing / for a folder",
    },
  );
export type SectionPath = z.infer<typeof SectionPath>;

/** `docs/sections.json`: `{ "sections": { "<section id>": "<path>" } }`. */
export const SectionMapFile = z
  .object({ sections: z.partialRecord(SectionId, SectionPath) })
  .strict();
export type SectionMapFile = z.infer<typeof SectionMapFile>;

/** Who last confirmed a section matches the system: a merged PR, a weekly review or Andy. */
export const SectionConfirmedBy = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pull_request"),
    number: z.number().int().positive(),
    url: z.string().url().max(500),
  }),
  z.object({ kind: z.literal("review"), reviewId: z.string().min(1).max(200) }),
  z.object({ kind: z.literal("owner") }),
]);
export type SectionConfirmedBy = z.infer<typeof SectionConfirmedBy>;

export const SectionConfirmation = z.object({ at: Timestamp, by: SectionConfirmedBy });
export type SectionConfirmation = z.infer<typeof SectionConfirmation>;

/**
 * Spread into `Project`: when each section was last confirmed, set by the writes that follow
 * (AI-740 docs PRs, AI-741 first fill, weekly reviews). Projects stored before it read as `{}`.
 */
export const projectSectionFields = {
  sectionConfirmations: z.partialRecord(SectionId, SectionConfirmation).default({}),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectSectionPatch = {
  sectionConfirmations: z.partialRecord(SectionId, SectionConfirmation).optional(),
};

export const SectionEntry = z.object({ name: z.string(), path: z.string() });
export type SectionEntry = z.infer<typeof SectionEntry>;

export const SectionView = z.object({
  id: SectionId,
  title: z.string(),
  /** The backing path as mapped, with its `#heading` or trailing `/`. */
  path: z.string(),
  kind: z.enum(["file", "heading", "folder"]),
  /** `missing`: no such file, heading or folder yet; the path is where it would be written. */
  state: z.enum(["present", "missing"]),
  /** The file's or heading's markdown; null for a folder or a missing section. */
  markdown: z.string().nullable(),
  /** A folder's files, sorted; null for a file or heading. */
  entries: z.array(SectionEntry).nullable(),
  /** The text or the entries were cut at their cap. */
  truncated: z.boolean(),
  lastConfirmed: SectionConfirmation.nullable(),
});
export type SectionView = z.infer<typeof SectionView>;

export const SectionsView = z.discriminatedUnion("readable", [
  z.object({
    readable: z.literal(true),
    page: SectionPage,
    repo: z.string(),
    defaultBranch: z.string(),
    /** `repo`: `docs/sections.json` mapped at least one section; `default`: the default layout. */
    layout: z.enum(["default", "repo"]),
    /** Why `docs/sections.json` was ignored, when it is there but invalid. */
    mapProblem: z.string().nullable(),
    sections: z.array(SectionView),
  }),
  z.object({ readable: z.literal(false), problem: z.string() }),
]);
export type SectionsView = z.infer<typeof SectionsView>;
