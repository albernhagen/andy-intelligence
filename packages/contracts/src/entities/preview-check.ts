import { z } from "zod";
import { ResultBlockers } from "./blockers";
import {
  CriterionResult,
  TicketOutcome,
  VERIFY_LIMITS,
  VerifyEvidence,
  ticketOutcome,
} from "./verify";

/**
 * A preview-check verdict (AI-877): the result of `platform/procedures/preview-check.md`, one
 * agent run that opens a PR's preview URL in a headless browser and checks each acceptance
 * criterion. It reuses verify's per-criterion shape and adds screenshots. The agent's copy is
 * `platform/procedures/preview-check.schema.json`; this schema is the control plane's check.
 * Everything in it is untrusted agent output about untrusted preview content, so every field is
 * capped (ADR-0028).
 */

export const PREVIEW_CHECK_LIMITS = {
  summary: VERIFY_LIMITS.summary,
  /** Tickets one preview check may name (a PR normally has one). */
  tickets: 5,
  criteria: VERIFY_LIMITS.criteria,
  criterion: VERIFY_LIMITS.criterion,
  reason: VERIFY_LIMITS.reason,
  evidence: VERIFY_LIMITS.evidence,
  detail: VERIFY_LIMITS.detail,
  /** Screenshots one criterion may carry. */
  screenshotsPerCriterion: 3,
  /** Screenshots one verdict may carry, across all criteria. */
  screenshots: 20,
  /** Screenshot path length, relative to the run's artifacts directory. */
  path: 200,
  /** Screenshot caption length. */
  caption: 300,
} as const;

/** The preview check's wall-clock cap, in minutes (ADR-0028); the procedure states it. */
export const PREVIEW_CHECK_CAP_MINUTES = 10;

const capped = (max: number) => z.string().trim().min(1).max(max);

// Local copy of TicketKey (./index imports verify.ts, so it cannot be imported here).
const Key = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-[0-9]+$/);

/**
 * A screenshot the agent saved in its artifacts directory: a relative path (no leading slash,
 * no `..`, no backslash) and a caption saying what it shows.
 */
export const PreviewScreenshot = z.strictObject({
  path: capped(PREVIEW_CHECK_LIMITS.path)
    .regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/, "path must be relative")
    .refine((p) => p.split("/").every((s) => s !== ".."), "path must not contain .."),
  caption: capped(PREVIEW_CHECK_LIMITS.caption),
});
export type PreviewScreenshot = z.infer<typeof PreviewScreenshot>;

/** One criterion's check: pass and fail need evidence or a screenshot, skipped needs a reason. */
export const PreviewCriterionCheck = z
  .strictObject({
    criterion: capped(PREVIEW_CHECK_LIMITS.criterion),
    result: CriterionResult,
    reason: z.string().trim().max(PREVIEW_CHECK_LIMITS.reason),
    evidence: z
      .array(
        VerifyEvidence.refine(
          (e) => e.kind !== "screenshot",
          "screenshots go in `screenshots`",
        ).refine((e) => e.kind !== "test", "unit tests are not preview evidence"),
      )
      .max(PREVIEW_CHECK_LIMITS.evidence),
    screenshots: z.array(PreviewScreenshot).max(PREVIEW_CHECK_LIMITS.screenshotsPerCriterion),
  })
  .superRefine((c, ctx) => {
    if (c.result === "skipped" && c.reason === "") {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "a skipped check needs a reason" });
    }
    if (c.result !== "skipped" && c.evidence.length + c.screenshots.length === 0) {
      ctx.addIssue({ code: "custom", path: ["evidence"], message: "pass or fail needs evidence" });
    }
  });
export type PreviewCriterionCheck = z.infer<typeof PreviewCriterionCheck>;

/** A ticket's verdict follows from its criteria, as in verify (ADR-0239). */
export const PreviewTicketVerdict = z
  .strictObject({
    key: Key,
    verdict: TicketOutcome,
    criteria: z.array(PreviewCriterionCheck).min(1).max(PREVIEW_CHECK_LIMITS.criteria),
  })
  .superRefine((t, ctx) => {
    const expected = ticketOutcome(t);
    if (t.verdict !== expected) {
      ctx.addIssue({ code: "custom", path: ["verdict"], message: `verdict must be ${expected}` });
    }
  });
export type PreviewTicketVerdict = z.infer<typeof PreviewTicketVerdict>;

/**
 * The preview fails if any ticket fails; otherwise it passes, unverified tickets included, so
 * `pass` can mean nothing was checked: a consumer must read the per-ticket verdicts.
 * Ticket keys are unique and the whole verdict carries at most `screenshots` screenshots.
 */
export const PreviewCheckVerdict = z
  .strictObject({
    summary: capped(PREVIEW_CHECK_LIMITS.summary),
    verdict: z.enum(["pass", "fail"]),
    tickets: z.array(PreviewTicketVerdict).min(1).max(PREVIEW_CHECK_LIMITS.tickets),
    blockers: ResultBlockers,
  })
  .superRefine((v, ctx) => {
    const expected = v.tickets.some((t) => t.verdict === "fail") ? "fail" : "pass";
    if (v.verdict !== expected) {
      ctx.addIssue({ code: "custom", path: ["verdict"], message: `verdict must be ${expected}` });
    }
    const keys = v.tickets.map((t) => t.key);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: "custom", path: ["tickets"], message: "ticket keys must be unique" });
    }
    const shots = v.tickets.reduce(
      (n, t) => n + t.criteria.reduce((m, c) => m + c.screenshots.length, 0),
      0,
    );
    if (shots > PREVIEW_CHECK_LIMITS.screenshots) {
      ctx.addIssue({
        code: "custom",
        path: ["tickets"],
        message: `at most ${PREVIEW_CHECK_LIMITS.screenshots} screenshots per verdict`,
      });
    }
  });
export type PreviewCheckVerdict = z.infer<typeof PreviewCheckVerdict>;

/**
 * The check the control plane runs on a task's result: the verdict, and every ticket in it is one
 * the task was given. A foreign key (from preview content or a confused agent) is rejected.
 */
export function previewCheckVerdictFor(taskKeys: readonly string[]) {
  const allowed = new Set(taskKeys);
  return PreviewCheckVerdict.superRefine((v, ctx) => {
    for (const [i, t] of v.tickets.entries()) {
      if (!allowed.has(t.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["tickets", i, "key"],
          message: `${t.key} is not a ticket in this task`,
        });
      }
    }
  });
}
