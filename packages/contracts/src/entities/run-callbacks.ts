import { z } from "zod";
import { FETCH_HOSTS_MAX, FetchHost } from "./fetch-host";
import { agentFileNotesOf } from "./agent-files";
import { Effort, RunStep } from "./common";
import { CheckCommand, CheckCommands } from "./check-commands";
import { JUDGE_MODEL_ID, TaskEvalReviewAgent } from "./task-evals";
import { VerifyTarget } from "./verify";
import { PreviewCheckTarget } from "./preview-check";
import { deniedEditsOf } from "./blockers";
import { ScorerSampling } from "./scorers";
import { WEB_SEARCH_LIMITS, webSearchesOf } from "./web-search";

/**
 * The run callbacks an agent task's executor makes (ADR-0063): it fetches its instructions,
 * then reports. Additive changes only: the executor is built against them. AI-926 (ADR-0376)
 * moved them here from the removed local runner's file.
 */

/** `GET /runs/{id}/context`: the run's instructions. The first call marks the run running. */
export const RunContextResponse = z.object({
  runId: z.string().min(1),
  step: RunStep,
  /** AI-1420: the full model id a family name (`opus`) stands for now, from the model catalog. */
  model: z.string().min(1),
  maxTurns: z.number().int().positive(),
  /** Untrusted ticket text inside: hand it to the agent as data. */
  prompt: z.string().min(1),
  ticket: z.object({ projectId: z.string(), key: z.string(), title: z.string() }).nullable(),
  /** The branch a build, sync or fix run pushes; null for other steps. */
  branch: z.string().nullable(),
  /** The open PR a sync or fix run works on, and the head it started from; null for other steps. */
  sync: z.object({ pullRequest: z.number().int().positive(), headSha: z.string() }).nullable(),
  /**
   * The route's billing (AI-260): the executor checks its credential matches (`pay_per_use`: the
   * API key, never the subscription token). Same values as `BillingType`; absent: subscription.
   */
  billingType: z.enum(["subscription", "pay_per_use"]).optional(),
  /** A pay_per_use task's budget in USD (its spend reservation); null or absent otherwise. */
  maxBudgetUsd: z.number().positive().nullable().optional(),
  /** A verify task's deployed URL and commit (AI-188: M6.7); null or absent for other steps. */
  verify: VerifyTarget.nullable().optional(),
  /**
   * AI-879 (ADR-0458): a preview-check task's preview URL, service, PR and head commit; null or
   * absent for other steps. The executor checks the URL again before it mints a token.
   */
  previewCheck: PreviewCheckTarget.nullable().optional(),
  /** Hosts the task may fetch (AI-412, ADR-0167); absent or empty for every step that runs now. */
  fetchHosts: z.array(FetchHost).max(FETCH_HOSTS_MAX).optional(),
  /**
   * AI-670 (ADR-0240): a build, sync or fix task's check commands, the project's own or the
   * default; the executor runs them itself before it pushes a sync or fix. Absent for other steps.
   */
  checks: CheckCommands.min(1).optional(),
  /**
   * AI-1307: an integrate task's e2e command, the project's own (AI-856). The executor's context
   * job checks it again with the check-command rules (R-AI-670) and refuses the task without one;
   * absent for every other step.
   */
  e2eCommand: CheckCommand.optional(),
  /**
   * AI-1472 (ADR-0743): a refine or spike task's web search cap. The executor then runs it under
   * the profile's searching entry for that step; absent for every other task, which stays offline.
   */
  webSearchCap: z.number().int().min(1).max(WEB_SEARCH_LIMITS.perTask).optional(),
  /** AI-675: the route's effort level, passed to Claude Code as `--effort`; null or absent: none. */
  effort: Effort.nullable().optional(),
  /**
   * AI-700 (ADR-0245): an eval task. The executor checks out `baseSha` (a fix: the red head,
   * also in `sync`) and publishes nothing: no push, no PR. Null or absent for every other task.
   */
  eval: z
    .object({
      baseSha: z.string().regex(/^[0-9a-f]{40}$/),
      /**
       * AI-701: the graders' inputs. Build and fix: the hidden test files copied in from
       * `knownGoodSha` before the executor runs the checks. Build and refine: the criteria the
       * judge marks, on `judgeModel` (no judge when null).
       */
      knownGoodSha: z
        .string()
        .regex(/^[0-9a-f]{40}$/)
        .nullable()
        .optional(),
      hiddenTests: z.array(z.string().max(300)).max(20).optional(),
      criteria: z.array(z.string().max(1000)).max(20).optional(),
      judgeModel: z.string().regex(JUDGE_MODEL_ID).nullable().optional(),
      /**
       * AI-1136: a review case's agent: the executor reads that agent's procedure and result
       * schema (`platform/procedures/<agent>.md`) in place of the step's. Null for other cases.
       */
      reviewAgent: TaskEvalReviewAgent.nullable().optional(),
    })
    .nullable()
    .optional(),
  /**
   * AI-729: the platform commit the control plane was built from. The task reads its step's
   * procedure and result schema there, so the result it returns is the one this control plane
   * checks, even while a newer merge waits to deploy. Null or absent (a build without it, local
   * development): the executor's own commit, as before.
   */
  procedureSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  /**
   * AI-1256 (ADR-0606): the sampling decision made when the task started: whether it was
   * sampled, the scorers to run after the agent (read from `platform/procedures/scorers/`), and
   * whether the scorer cap stopped them. Null or absent: run no scorer.
   */
  scorers: ScorerSampling.nullable().optional(),
  /**
   * AI-1257: the model the scorers run on: the project's first cheap-tier subscription route on
   * Claude Code, as the eval judge's. Null or absent (no scorers, or no such route): no scorer runs.
   */
  scorerModel: z.string().regex(JUDGE_MODEL_ID).nullable().optional(),
});
export type RunContextResponse = z.infer<typeof RunContextResponse>;

/**
 * `POST /runs/{id}/report`, from the Actions `report` job. `cancelled`: the executor stopped the
 * task on its own; the run ends cancelled.
 */
export const RunReportRequest = z.object({
  status: z.enum(["succeeded", "failed", "cancelled"]),
  summary: z.string().nullable(),
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  /** AI-1420: the model id Claude Code says it ran; absent when its log names none. */
  model: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
    .optional()
    .catch(undefined),
  /** The step's structured result (refine: RefineOutput); the control plane checks it. */
  output: z.unknown().optional(),
  /** Build: the branch and PR the publish step made; checked to be the run's own. */
  branch: z.string().max(200).nullable().optional(),
  pullRequest: z.string().max(500).nullable().optional(),
  /** Build: tooling or dependency files the change touches (flagged on the PR). */
  toolingFiles: z.array(z.string().max(300)).max(50).optional(),
  /**
   * AI-1189 (ADR-0535): an Improve task's PRs, one per published fix: `fix` is the fix's place in
   * the agent's result (1 to 3), `number` the PR it opened in the run's repo, on the branch
   * `improve/<runId>/<fix>`. The control plane records each on the week's Improve run.
   */
  improvePullRequests: z
    .array(
      z.strictObject({
        fix: z.number().int().min(1).max(3),
        number: z.number().int().positive(),
      }),
    )
    .max(3)
    .optional(),
  /**
   * AI-1575 (ADR-0792): build, fix and sync: the edits to agent rules files the publish step left
   * out of the pull request. Read leniently (`agentFileNotesOf`), like `deniedEdits`.
   */
  agentFileNotes: z.unknown().transform(agentFileNotesOf).optional(),
  /** AI-1575: an Improve task's pull request that brings the agent rules files up to date. */
  agentFilesPullRequest: z.number().int().positive().optional().catch(undefined),
  /** Sync: the PR already contained the default branch, so the agent didn't run (AI-72). */
  alreadyCurrent: z.boolean().optional(),
  /**
   * A failed run only: the executor failed before the agent ran (sandbox check, setup,
   * credential), so the fault is the platform's, not the ticket's (ADR-0177). Changes only the
   * words the ticket shows.
   */
  platformFailure: z.boolean().optional(),
  /**
   * A failed run only: the executor's own reason when it failed the run after the agent (its
   * change was refused or over the cap, the publish step failed), AI-652. The control plane
   * stores it as the run's error, so the ticket shows it rather than the agent's summary.
   */
  executorError: z.string().max(1000).nullable().optional(),
  /**
   * AI-965: checkout paths the task runner's permission profile refused an edit on (its own
   * record, not the agent's words). Read leniently (`deniedEditsOf`): a bad value is dropped,
   * never a rejected report.
   */
  deniedEdits: z.unknown().transform(deniedEditsOf).optional(),
  /**
   * AI-1472: the web searches the task made, read from its log (not the agent's words). Read
   * leniently; absent or null: the task has no web search, or no log came back.
   */
  webSearches: z.unknown().transform(webSearchesOf).optional(),
  /** Sync: the merge commit the publish step pushed. */
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  /** The agent's last rate-limit event; checked separately, so a bad one can't lose the report. */
  rateLimits: z.unknown().optional(),
  /** The agent's token usage; checked separately, a bad one leaves the cost unknown. */
  usage: z.unknown().optional(),
  /** AI-701: an eval task's grades (`TaskEvalGrade`); checked separately, a bad one fails the case. */
  evalGrade: z.unknown().optional(),
  /**
   * AI-1256 (ADR-0606): a sampled task's scorer grades (`ScorerGrade[]`). Checked separately
   * like `evalGrade`: a bad list is dropped, never a rejected report.
   */
  scorerGrades: z.unknown().optional(),
  /**
   * AI-1195 (ADR-0530): the commit the executor checked out before the agent ran (its own
   * `git rev-parse HEAD`, read before the agent touched the checkout). Absent: unknown, and the
   * task can't become an eval case.
   */
  startSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
});
export type RunReportRequest = z.infer<typeof RunReportRequest>;

/** `{ result: "duplicate" }` for a replayed or late report: nothing changed. */
export const RunReportResponse = z.object({ result: z.enum(["recorded", "duplicate"]) });
export type RunReportResponse = z.infer<typeof RunReportResponse>;
