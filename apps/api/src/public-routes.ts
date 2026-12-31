// Public routes: registered before the /api sign-in middleware, so each must check its own
// caller (OIDC token or HMAC signature). One line per module, sorted by module path
// (AI-145). Adding one is an entry point: update docs/security/threat-model.md in the same PR.
export { publicRoutes as alertTickets } from "./alert-tickets";
export { publicRoutes as budgetNotification } from "./budget-notification";
export { publicRoutes as currentModels } from "./current-models";
export { publicRoutes as deployments } from "./deployments";
export { publicRoutes as agentTokenSync } from "./github/agent-token-sync";
export { publicRoutes as baselineDeviations } from "./github/baseline-deviations";
export { publicRoutes as systemReviewModel } from "./github/system-review-model";
export { publicRoutes as githubToken } from "./github/token";
export { publicRoutes as githubWebhooks } from "./github/webhooks";
export { publicRoutes as modelRefresh } from "./model-refresh";
export { publicRoutes as notify } from "./notify";
export { publicRoutes as previewReports } from "./preview-reports";
export { publicRoutes as repeatedProblems } from "./repeated-problems";
export { publicRoutes as reviewDispatch } from "./review-dispatch";
export { publicRoutes as reviewFindings } from "./review-findings";
export { publicRoutes as runs } from "./runs";
export { publicRoutes as watchdog } from "./watchdog";
