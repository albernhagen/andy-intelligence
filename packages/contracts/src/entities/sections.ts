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
  "product.future",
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

/**
 * Where a pending section change came from (AI-740): Andy on the page or over MCP, a chat, a
 * merged PR, a weekly review or the first fill (AI-741). Later writers (AI-774 plans, AI-778
 * review fixes) reuse the store.
 */
export const SectionChangeSource = z.enum(["owner", "chat", "merged_pr", "review", "first_fill"]);
export type SectionChangeSource = z.infer<typeof SectionChangeSource>;

/** Characters one section edit may hold; more is refused with the limit. */
export const SECTION_EDIT_MAX_CHARS = 20_000;

/** Characters a review fix's reason (its finding's title) may hold. */
export const SECTION_REASON_MAX_CHARS = 300;

/**
 * One section's new text, not yet on the default branch (AI-740). Held by the control plane until
 * its docs PR merges (then cleared, and the section confirmed) or it is discarded. Untrusted text:
 * it reaches agent prompts through the repo once merged.
 */
export const PendingSectionChange = z.object({
  sectionId: SectionId,
  /** The section's backing path when it was saved (`file.md` or `file.md#heading`). */
  path: SectionPath,
  markdown: z.string().max(SECTION_EDIT_MAX_CHARS),
  source: SectionChangeSource,
  at: Timestamp,
  /**
   * AI-1289: the section's default-branch text when the change was saved, cut at the page's read
   * cap; null when the section had no file or heading. Absent on changes stored before it, which
   * are never judged stale. A page read compares it with the section's current text: a review fix
   * whose base no longer matches is dropped, any other change is marked out of date.
   */
  base: z.string().max(SECTION_EDIT_MAX_CHARS).nullable().optional(),
  /** AI-1289: a review fix's finding title, shown above its diff; null or absent otherwise. */
  reason: z.string().max(SECTION_REASON_MAX_CHARS).nullable().optional(),
});
export type PendingSectionChange = z.infer<typeof PendingSectionChange>;

/**
 * AI-778: one Needs-you row per project holding weekly-review proposals (pending changes with
 * source `review`), however many sections they cover.
 */
export const SectionProposalRow = z.object({
  projectId: z.string(),
  projectKey: z.string(),
  projectName: z.string(),
  /**
   * AI-1289: each proposed fix's section and why the review proposed it (null: not given);
   * AI-1415: `at`, when the review stored it.
   */
  sections: z.array(
    z.object({
      id: SectionId,
      reason: z.string().max(SECTION_REASON_MAX_CHARS).nullable(),
      at: Timestamp,
    }),
  ),
  /**
   * AI-1415: what Autopilot's rule reads besides the sections: whether an unsent change from Andy,
   * a chat or the first fill also waits, whether the docs PR is open, until when the docs PR cap
   * held Autopilot's send (null: it didn't), when a send of its that didn't finish began, and
   * the save time of the newest fix it held as maybe private (AI-1463).
   */
  otherChanges: z.boolean(),
  docsPrOpen: z.boolean(),
  heldUntil: Timestamp.nullable(),
  sendFailedAt: Timestamp.nullable(),
  privateTextAt: Timestamp.nullable(),
});
export type SectionProposalRow = z.infer<typeof SectionProposalRow>;

/** The project's one open docs PR (AI-740): every pending change is committed on its branch. */
export const DocsPullRequest = z.object({
  number: z.number().int().positive(),
  url: z.string().url().max(500),
  branch: z.string().min(1).max(100),
  /** Changed files on a kept path (ADR-0124): Andy merges the PR whatever the merge mode. */
  keptFiles: z.array(z.string().max(200)).max(50),
  openedAt: Timestamp,
});
export type DocsPullRequest = z.infer<typeof DocsPullRequest>;

/**
 * AI-1415: Autopilot's send of review fixes, kept from just before its docs PR opens until every
 * file is on it, then cleared. `sending`: in flight, or cut off with a partial PR left open;
 * `failed`: it didn't finish and its PR is closed, so those fixes are Andy's.
 */
export const DocFixSend = z.object({ at: Timestamp, status: z.enum(["sending", "failed"]) });
export type DocFixSend = z.infer<typeof DocFixSend>;

/** Pending changes and the open docs PR, as `list_section_changes` and the pages show them. */
export const SectionChanges = z.object({
  changes: z.array(PendingSectionChange),
  pullRequest: DocsPullRequest.nullable(),
});
export type SectionChanges = z.infer<typeof SectionChanges>;

export const SectionEditRequest = z.object({
  /** Over the cap is refused by the service with the limit, not cut. */
  markdown: z.string().max(SECTION_EDIT_MAX_CHARS * 2),
});
export type SectionEditRequest = z.infer<typeof SectionEditRequest>;

/** What a send did: opened the PR, synced the open one, or nothing (no pending changes). */
export const SectionSendResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("opened"), pullRequest: DocsPullRequest }),
  z.object({ status: z.literal("updated"), pullRequest: DocsPullRequest }),
  z.object({ status: z.literal("nothing_to_send") }),
]);
export type SectionSendResult = z.infer<typeof SectionSendResult>;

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
 * The first fill (AI-741, ADR-0297): one read-only agent task drafts every empty section. Set when
 * a task starts (`runId`), or when the automatic check found no empty section (`runId` null), so
 * the automatic start happens at most once per project. Andy may start another from the pages.
 */
export const FirstFillRecord = z.object({
  runId: z.string().min(1).max(100).nullable(),
  at: Timestamp,
});
export type FirstFillRecord = z.infer<typeof FirstFillRecord>;

/** Characters the first fill's summary may hold. */
export const FIRST_FILL_SUMMARY_MAX = 2000;

/**
 * The first-fill task's result, checked by the control plane;
 * `platform/procedures/first-fill.schema.json` is the agent's copy. Untrusted agent text: each
 * draft is stored only for a section that is still empty, as a pending change.
 */
export const FirstFillOutput = z
  .object({
    summary: z.string().min(1).max(FIRST_FILL_SUMMARY_MAX),
    sections: z
      .array(
        z
          .object({
            sectionId: SectionId,
            markdown: z.string().trim().min(1).max(SECTION_EDIT_MAX_CHARS),
          })
          .strict(),
      )
      .max(SectionId.options.length)
      .refine((list) => new Set(list.map((s) => s.sectionId)).size === list.length, {
        message: "each section at most once",
      }),
  })
  .strict();
export type FirstFillOutput = z.infer<typeof FirstFillOutput>;

/** The last first-fill task as the pages show it: running, done, or failed and why. */
export const FirstFillView = z.object({
  runId: z.string(),
  status: z.enum(["running", "succeeded", "failed"]),
  startedAt: Timestamp,
  /** What the task did (succeeded) or why it failed; null while running. */
  message: z.string().max(2000).nullable(),
});
export type FirstFillView = z.infer<typeof FirstFillView>;

/**
 * Spread into `Project`: when each section was last confirmed, set by the writes that follow
 * (AI-740 docs PRs, AI-741 first fill, weekly reviews), and the pending changes and docs PR
 * (AI-740). Projects stored before them read as empty.
 */
export const projectSectionFields = {
  sectionConfirmations: z.partialRecord(SectionId, SectionConfirmation).default({}),
  /** Saved section edits not yet merged (AI-740), one per section at most. */
  pendingSectionChanges: z.array(PendingSectionChange).max(SectionId.options.length).default([]),
  docsPullRequest: DocsPullRequest.nullable().default(null),
  /** AI-1415: until when the docs PR cap held Autopilot's last try to send review fixes. */
  docFixesHeldUntil: Timestamp.nullable().default(null),
  docFixSend: DocFixSend.nullable().default(null),
  /**
   * AI-1463: fixes saved up to this time may hold something private, so Autopilot doesn't send
   * them; null when it never held any.
   */
  docFixesPrivateAt: Timestamp.nullable().default(null),
  /** The first fill (AI-741); null until its automatic check or a start. */
  firstFill: FirstFillRecord.nullable().default(null),
};
/** Spread into `ProjectPatch` (storage only; set by the domain). */
export const projectSectionPatch = {
  sectionConfirmations: z.partialRecord(SectionId, SectionConfirmation).optional(),
  pendingSectionChanges: z.array(PendingSectionChange).max(SectionId.options.length).optional(),
  docsPullRequest: DocsPullRequest.nullable().optional(),
  docFixesHeldUntil: Timestamp.nullable().optional(),
  docFixSend: DocFixSend.nullable().optional(),
  docFixesPrivateAt: Timestamp.nullable().optional(),
  firstFill: FirstFillRecord.nullable().optional(),
};

export const SectionEntry = z.object({ name: z.string(), path: z.string() });
export type SectionEntry = z.infer<typeof SectionEntry>;

/**
 * One feature doc in a Features section backed by a folder (AI-1010): its `# title`, its
 * what-it-does paragraph (shown as How it works) and its `**How to use:**` line. A doc without a
 * title or a How to use line is still listed, by file name, with `wellFormed` false.
 */
export const FeatureDoc = z.object({
  path: z.string(),
  /** The file name, shown when the doc has no title. */
  name: z.string(),
  title: z.string().nullable(),
  howItWorks: z.string(),
  howToUse: z.string(),
  wellFormed: z.boolean(),
});
export type FeatureDoc = z.infer<typeof FeatureDoc>;

/** One glossary term and its meaning (AI-1010), from its file in the glossary folder. */
export const GlossaryTerm = z.object({ term: z.string(), meaning: z.string(), path: z.string() });
export type GlossaryTerm = z.infer<typeof GlossaryTerm>;

/** One glossary group: a subfolder's title, its intro and its terms, in the glossary's own order. */
export const GlossaryGroup = z.object({
  title: z.string(),
  /** The text under the group's title in its README; may be empty. */
  intro: z.string(),
  path: z.string(),
  terms: z.array(GlossaryTerm),
});
export type GlossaryGroup = z.infer<typeof GlossaryGroup>;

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
  /** The saved edit waiting for its docs PR to merge (AI-740); null when none. */
  pending: PendingSectionChange.nullable(),
  /**
   * AI-1289: the section changed on the default branch since `pending` was saved, so sending it
   * would overwrite newer text. False when there is no pending change or its base is unknown.
   */
  pendingStale: z.boolean().default(false),
  /** AI-1010: the Features section backed by a folder, one row per feature doc, by file name. */
  features: z.array(FeatureDoc).optional(),
  /** AI-1010: the Glossary section backed by the glossary folder, its groups and terms. */
  glossary: z.array(GlossaryGroup).optional(),
  /** AI-1010: files left out of `features` or `glossary`: unreadable, or a glossary file that failed to parse. */
  skipped: z.array(z.string()).optional(),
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
    /** The project's open docs PR holding the pending changes (AI-740); null when none. */
    pullRequest: DocsPullRequest.nullable(),
    /** The project's last first-fill task (AI-741); null when none ran. */
    firstFill: FirstFillView.nullable().default(null),
    /**
     * Sections on this page a first fill may draft (AI-741): no text, no pending change, a
     * markdown file under `docs/`. 0 for a caller who may not edit sections.
     */
    draftable: z.number().int().min(0).default(0),
    /** Brief sections cut to their word cap when built from the pending changes (AI-744). */
    briefTrimmed: z.array(z.string()).optional(),
  }),
  z.object({ readable: z.literal(false), problem: z.string() }),
]);
export type SectionsView = z.infer<typeof SectionsView>;

/** A markdown file under `docs/`; no segment starts with a dot, so no `.`, `..` or hidden file. */
export const DocsFilePath = z
  .string()
  .max(200)
  .regex(/^docs\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/, {
    message: "a markdown file under docs/",
  });

/** The docs PR branch: `docs/<project id>-<when>-<random>` (AI-740). */
export const DocsBranch = z.string().regex(/^docs\/[a-z0-9-]{1,60}$/);

/**
 * Files committed on an open docs PR's branch (AI-740: a later edit joins the open PR). Only
 * markdown under `docs/` on a `docs/` branch; `content` null deletes the file.
 */
export const DocsCommit = z.object({
  branch: DocsBranch,
  files: z
    .array(z.object({ path: DocsFilePath, content: z.string().max(100_000).nullable() }))
    .min(1)
    .max(SectionId.options.length),
  message: z.string().min(1).max(200),
});
export type DocsCommit = z.infer<typeof DocsCommit>;
