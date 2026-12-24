import { z } from "zod";

/** Where a file proposal's extra files may go (AI-412, AI-494). */
const EXTRA_FILE_PATHS: readonly RegExp[] = [
  /^docs\/product\/[A-Za-z0-9_-]+\.md$/,
  /^docs\/architecture\/overview\.md$/,
  /^docs\/architecture\/adr\/\d{4}-[a-z0-9-]+\.md$/,
  /^AGENTS\.md$/,
];

/**
 * One file proposed as a pull request (AI-107): committed on a new branch cut from the default
 * branch, then opened into it. `content` is untrusted text; nothing reads it as instructions.
 */
export const FileProposal = z.object({
  branch: z.string().regex(/^[a-z][a-z0-9-]{0,30}\/[a-z0-9-]{1,60}$/),
  path: z
    .string()
    .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
    .max(200)
    // Only plain relative segments: no `.` or `..` (the pattern already refuses a leading or
    // doubled `/`, backslashes and `%`, so nothing can be encoded or normalised around the
    // guard below).
    .refine((p) => p.split("/").every((seg) => seg !== "." && seg !== ".."), {
      message: "a proposal path can't have . or .. segments",
    })
    // Never workflows or agent settings, whoever calls it (defense in depth).
    .refine((p) => !/^\.(github|claude)(\/|$)/i.test(p), {
      message: "a proposal can't write under .github/ or .claude/",
    }),
  content: z.string().max(100_000),
  message: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  body: z.string().max(2000),
  /**
   * More files in the same PR (AI-412: the brief's research summary), each its own commit on
   * the branch; same path rules as `path`. Absent or empty: one file.
   */
  extraFiles: z
    .array(
      z.object({
        path: z
          .string()
          .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
          .max(200)
          .refine((p) => p.split("/").every((seg) => seg !== "." && seg !== ".."))
          .refine((p) => !/^\.(github|claude)(\/|$)/i.test(p))
          // Product docs (AI-412: the research summary) and the architecture foundation
          // (AI-494: the overview, an ADR, AGENTS.md, whose block is fixed text); nothing that
          // steers CI.
          .refine((p) => EXTRA_FILE_PATHS.some((re) => re.test(p)), {
            message:
              "an extra file must be docs/product/<name>.md, docs/architecture/overview.md, docs/architecture/adr/NNNN-<slug>.md or AGENTS.md",
          }),
        content: z.string().max(100_000),
      }),
    )
    .max(3)
    .optional(),
});
export type FileProposal = z.infer<typeof FileProposal>;

/** A plain relative path: no leading or doubled `/`, backslash, `%`, or `.`/`..` segment. */
const PlainRepoPath = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/)
  .max(200)
  .refine((p) => p.split("/").every((seg) => seg !== "." && seg !== ".."), {
    message: "a path can't have . or .. segments",
  });

/** At most this many files in one baseline pull request (ADR-0028); 60 since AI-563 put workflows in the registration PR (38 at most then). */
export const MAX_BASELINE_FILES = 60;

/**
 * The only workflow and agent-settings paths a baseline proposal may write (ADR-0202): a workflow
 * file directly under `.github/workflows/` (exact case), and `.claude/settings.json`. Anything else
 * under either folder is refused, whoever calls it.
 */
const BASELINE_WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml$/;
const BASELINE_AGENT_SETTINGS = ".claude/settings.json";

/** Whether a baseline proposal may write `p` under the held folders (true outside them). */
export function baselineHeldPathAllowed(p: string): boolean {
  if (/^\.github\/workflows(\/|$)/i.test(p)) return BASELINE_WORKFLOW_PATH.test(p);
  if (/^\.claude(\/|$)/i.test(p)) return p === BASELINE_AGENT_SETTINGS;
  return true;
}

/**
 * The platform files as one pull request from the App (AI-113): its files committed on a new
 * branch cut from the default branch, opened into it, with the report as the description. The
 * files come from the platform's source at its default branch, never from agent text. Both the
 * registration PR (AI-563) and the update PR (ADR-0202) may write top-level workflow files and
 * `.claude/settings.json`, nothing else under those folders.
 */
export const BaselineProposal = z.object({
  branch: z.string().regex(/^baseline\/[a-z0-9-]{1,60}$/),
  files: z
    .array(
      z.object({
        path: PlainRepoPath.refine(baselineHeldPathAllowed, {
          message:
            "a platform files proposal writes only top-level workflow files and .claude/settings.json there",
        }),
        content: z.string().max(100_000),
      }),
    )
    .min(1)
    .max(MAX_BASELINE_FILES),
  message: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  /** GitHub caps a description at 65,536 characters. */
  body: z.string().max(60_000),
});
export type BaselineProposal = z.infer<typeof BaselineProposal>;
