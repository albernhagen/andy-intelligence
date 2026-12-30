// Why a ticket waits on Andy, and what to do (ADR-0177, ADR-0189). The code lives in
// `needs-you-reason/`, one file per kind of cause (AI-1398): failed tasks, PR and merge,
// questions and plans, platform problems, plus the shared advice, action and flag files. This
// file keeps the package's public names, so callers import from "./needs-you-reason" as before.
export type {
  FlagWhy,
  NeedsYouAction,
  NeedsYouAdvice,
  RestartHelps,
} from "./needs-you-reason/types";
export { needsYouAction, needsYouLinks } from "./needs-you-reason/action";
export { adviceLine, needsYouAdvice } from "./needs-you-reason/advice";
export { CAUSE_RULES } from "./needs-you-reason/cause-rules";
export {
  FAILURE_CAUSE_LABEL,
  needsYouReasonOf,
  RUN_RESTART,
} from "./needs-you-reason/failed-tasks";
export { flagForAndy, flagStartFailed, systemReasonOf } from "./needs-you-reason/flags";
export { DEPLOY_RUN_LINK_LABEL } from "./needs-you-reason/platform";
export { branchRulesUrl, onlyToMerge } from "./needs-you-reason/pr-merge";
export { LEGACY_PLAN_CAUSES, questionsFlag, questionsReason } from "./needs-you-reason/questions";

/**
 * Public before the split but imported nowhere else in the repo (knip read them as used in
 * needs-you-reason.ts). `@public` keeps them in the package's exports without a knip finding.
 *
 * @public
 */
export type { AdviceTicket, HeldAsk } from "./needs-you-held";
/** @public */
export type { CauseRule, NeedsYouLink, StartRefusalInfo } from "./needs-you-reason/types";
/** @public */
export { adviceNeedsPr } from "./needs-you-reason/action";
/** @public */
export { failureReason, taskLinkLabel } from "./needs-you-reason/failed-tasks";
/** @public */
export { deployRunOf, PLATFORM_FIX_LABEL } from "./needs-you-reason/platform";
/** @public */
export { UPDATE_START_LABEL } from "./needs-you-reason/pr-merge";
