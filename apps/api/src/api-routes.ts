// Routes registered after the /api sign-in and body-limit middleware: every /api/* path gets
// it; the others here (MCP, OAuth) check their own caller and are allow-listed in
// `registries.test.ts`. One line per module, sorted by module
// path (AI-145): a module exports `apiRoutes: RouteModule` and gets one line here. Order is not
// significant: `routes.test.ts` proves no two routes can match the same request.
export { apiRoutes as architecture } from "./architecture-seed";
export { apiRoutes as autoPlan } from "./auto-plan";
export { apiRoutes as autopilot } from "./autopilot";
export { apiRoutes as baselineConfig } from "./baseline-config";
export { apiRoutes as board } from "./board";
export { apiRoutes as brief } from "./brief";
export { apiRoutes as catchUps } from "./catch-ups";
export { apiRoutes as configChanges } from "./config-changes";
export { apiRoutes as configProposals } from "./config-proposals";
export { apiRoutes as dashboard } from "./dashboard";
export { apiRoutes as dependencyBumps } from "./dependency-bumps";
export { apiRoutes as digest } from "./digest";
export { apiRoutes as dora } from "./dora";
export { apiRoutes as epicBreakdown } from "./epic-breakdown";
export { apiRoutes as epics } from "./epics";
export { apiRoutes as baselineDrift } from "./github/baseline-drift";
export { apiRoutes as baselineSettings } from "./github/baseline-settings";
export { apiRoutes as repoChoices } from "./github/repo-choices";
export { apiRoutes as githubSetup } from "./github/setup";
export { apiRoutes as ideate } from "./ideate";
export { apiRoutes as inFlight } from "./in-flight";
export { apiRoutes as mcp } from "./mcp";
export { apiRoutes as merges } from "./merges";
export { apiRoutes as milestoneInterview } from "./milestone-interview";
export { apiRoutes as milestoneMap } from "./milestone-map";
export { apiRoutes as milestones } from "./milestones";
export { apiRoutes as modelCatalog } from "./model-catalog";
export { apiRoutes as newWork } from "./new-work";
export { apiRoutes as nextActions } from "./next-actions";
export { apiRoutes as notify } from "./notify";
export { apiRoutes as notifyDigest } from "./notify-digest";
export { apiRoutes as onboarding } from "./onboarding";
export { apiRoutes as planChange } from "./plan-change";
export { apiRoutes as prWaits } from "./pr-waits";
export { apiRoutes as projectLogos } from "./project-logos";
export { apiRoutes as projectPlan } from "./project-plan";
export { apiRoutes as quota } from "./quota";
export { apiRoutes as ready } from "./ready";
export { apiRoutes as refineChat } from "./refine-chat";
export { apiRoutes as releases } from "./releases";
export { apiRoutes as roadmap } from "./roadmap";
export { apiRoutes as routing } from "./routing";
export { apiRoutes as runs } from "./runs";
export { apiRoutes as sectionChat } from "./section-chat";
export { apiRoutes as sections } from "./sections";
export { apiRoutes as setup } from "./setup";
export { apiRoutes as spend } from "./spend";
export { apiRoutes as spendProviders } from "./spend-providers";
export { apiRoutes as systemReviews } from "./system-reviews";
export { apiRoutes as taskEvals } from "./task-evals";
export { apiRoutes as tickets } from "./tickets";
export { apiRoutes as whatsNew } from "./whats-new";
export { apiRoutes as work } from "./work";
