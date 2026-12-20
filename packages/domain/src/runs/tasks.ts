// Part of the run service (AI-727: split from runs.ts).
import {
  WEEKLY_REVIEW_STEPS,
  type WeeklyReviewType,
  notFound,
  type EventActor,
  type QuotaLevel,
  type Deployment,
  VERIFY_LIMITS,
  E2eCommand,
  type Run,
} from "@andy/contracts";
import { isInFlight } from "../dispatch-caps";
import { PROVIDER_BILLING } from "../provider-billing";
import { DomainError, SlotFull } from "../errors";
import { INTEGRATE_PROMPT_TICKETS, INTEGRATE_RUN, integratePrompt } from "../integrator";
import { quotaBrakeReached, subscriptionQuotaLevels } from "../route-fallback";
import { WEEKLY_REVIEW_RUN } from "../weekly-reviews";
import { requireCan } from "../permissions";
import { TIER_ROUTES } from "../tiers";
import { resolveRoute, skippedText } from "../route-resolver";
import { DIGEST_SUMMARY_RUN } from "../digest-summary";
import { VERIFY_RUN } from "../verify-dispatch";
import { PROJECT_TASK_LIMITS, isProjectTaskStep, projectTaskPrompt } from "../project-tasks";
import { countsForDial, EPIC_TASK_LIMITS, routeSkips } from "./shared";
import type { FirstFillSection } from "../sections";
import { RunQueuedStarts } from "./queued";

/**
 * Starting agent tasks that aren't a ticket's step: project, epic, weekly, digest
 * and verify tasks.
 */
export abstract class RunAgentTasks extends RunQueuedStarts {
  /**
   * A project-level agent task the owner asks for (AI-134): `first-fill`. No
   * ticket; the cloud executor runs it read-only on the project's repo. One of each step per
   * project in flight; it counts against the project's dial and the global cap, and the
   * oldest wins a race, as for `start`. Never retried: a failure ends it (see the run's error).
   */
  async requestProjectTask(
    projectId: string,
    step: string,
    input: {
      /** AI-741: the empty sections a first-fill task drafts. */
      sections?: readonly FirstFillSection[];
    },
    actor: EventActor,
  ): Promise<Run> {
    // AI-741 (ADR-0297): the system starts a project's first fill on its own; every other start
    // is the owner's. `system` is set only by code, never from a request.
    if (!(actor === "system" && step === "first-fill")) requireCan(actor, "start_run", projectId);
    if (!isProjectTaskStep(step)) {
      throw new DomainError("invalid_step", `${step} is not a project-level agent task`);
    }
    if (!this.executor || !this.projectTasks) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const sameStep = (r: Run) => r.ticketId === null && r.step === step;
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some(sameStep)) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} already has a ${step} task in flight`,
      );
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
        [`limit: ${project.runsAtOnce}`],
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached", [
        `limit: ${cap}`,
      ]);
    }
    const limits = PROJECT_TASK_LIMITS[step];
    // Shaping a project reads the whole brief and weighs it: the strong tier.
    const run = await this.runs.create({
      projectId,
      ticketId: null,
      step,
      route: TIER_ROUTES.strong,
      tier: "strong",
      deadline: new Date(this.now().getTime() + limits.timeoutMinutes * 60_000).toISOString(),
      prompt: projectTaskPrompt(step, project, repo, { fill: input.sections ?? [] }),
      maxTurns: limits.maxTurns,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find(sameStep)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        null,
        repo,
        `Started a ${step} task (${run.route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /**
   * A plan-epic agent task the owner asks for (AI-383, ADR-0155): drafts one top-level epic's
   * child tickets as a proposal. A run on the epic, read-only on the cloud executor, never
   * retried. Refused (with the reason) when the epic can't take one (`prepareTask`), while one is
   * in flight for the epic, at the project's dial or the global cap; the oldest wins a race, as for
   * `requestProjectTask`. No cap on drafts per epic (AI-481, Andy 2026-12-03): every draft is
   * started by Andy (a click, or answering its questions), so redrafting can't loop on its own.
   */
  async requestEpicTask(
    projectId: string,
    epicRef: string,
    actor: EventActor,
    /** Auto-plan's start (AI-546): as `system`, and refused while the project is paused. */
    { auto = false }: { auto?: boolean } = {},
  ): Promise<Run> {
    if (!auto) requireCan(actor, "start_run", projectId);
    if (!this.executor || !this.epicTasks) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    if (auto && project.paused) {
      throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const { epic, prompt } = await this.epicTasks.prepareTask(project, epicRef, repo);
    const drafts = (await this.runs.listForTicket(projectId, epic.id)).filter(
      (r) => r.step === "plan-epic",
    );
    if (drafts.some((r) => isInFlight(r, this.now()))) {
      throw new DomainError("run_limit", `a plan-epic task for ${epic.key} is in flight`);
    }
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
        [`limit: ${project.runsAtOnce}`],
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached", [
        `limit: ${cap}`,
      ]);
    }
    const run = await this.runs.create({
      projectId,
      ticketId: epic.id,
      step: "plan-epic",
      route: TIER_ROUTES.strong,
      tier: "strong",
      deadline: new Date(
        this.now().getTime() + EPIC_TASK_LIMITS.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt,
      maxTurns: EPIC_TASK_LIMITS.maxTurns,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find((r) => r.ticketId === epic.id && r.step === "plan-epic")?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        epic,
        repo,
        `Started a plan-epic task (${run.route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /**
   * A weekly system review's agent task (AI-588, ADR-0221), started only by the control plane's
   * weekly pass (`WeeklyReviewService`), which checks the week's caps first: read-only on the
   * project's first repo, strong tier, WEEKLY_REVIEW_RUN's turns and deadline, never retried.
   * Refused while paused, with one of its type in flight, at the project's dial or the global cap;
   * the spend caps apply.
   */
  async requestWeeklyReview(
    projectId: string,
    type: WeeklyReviewType,
    prompt: string,
  ): Promise<Run> {
    if (!this.executor || !this.weeklyReviews) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    if (project.paused) throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const step = WEEKLY_REVIEW_STEPS[type];
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some((r) => r.step === step)) {
      throw new DomainError("run_limit", `a ${step} task for ${project.key} is in flight`);
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
        [`limit: ${project.runsAtOnce}`],
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached", [
        `limit: ${cap}`,
      ]);
    }
    const run = await this.runs.create({
      projectId,
      ticketId: null,
      step,
      route: TIER_ROUTES.strong,
      tier: "strong",
      deadline: new Date(
        this.now().getTime() + WEEKLY_REVIEW_RUN.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt,
      maxTurns: WEEKLY_REVIEW_RUN.maxTurns,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find((r) => r.step === step)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run).catch(async (err: unknown) => {
      await this.fail(run.id, err instanceof Error ? err.message : String(err));
      throw err;
    });
    try {
      return await this.dispatchRun(
        run,
        null,
        repo,
        `Started a ${step} task (${run.route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /**
   * The digest summary's agent task (AI-323, ADR-0137), started by `DigestSummaryService`: no
   * ticket, no tools, the `summarize` step's route. Refused while paused, at the quota reserve
   * (`quota`: the subscriptions' levels), at a run cap or with a summarize task in flight; the
   * service leaves the day waiting on those. One per project in flight; the oldest wins a race.
   */
  async requestDigestSummary(
    projectId: string,
    prompt: string,
    quota: Partial<Record<string, QuotaLevel>>,
  ): Promise<Run> {
    if (!this.executor || !this.digestSummaries) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    if (project.paused) throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    const resolved = resolveRoute("summarize", "fast", await this.routingOf(projectId));
    if (!resolved.route || resolved.route.harness === "direct") {
      const why = resolved.route
        ? "its route is direct, which isn't wired here"
        : skippedText(resolved.skipped);
      throw new DomainError(
        "no_route",
        `no usable summarize route in the ${resolved.tier} tier: ${why}`,
      );
    }
    const route = resolved.route;
    if (PROVIDER_BILLING[route.provider] === "subscription" && quota[route.provider] === "pause") {
      throw new DomainError("quota_reserve", `${route.provider} is at its quota reserve`);
    }
    const sameStep = (r: Run) => r.ticketId === null && r.step === "summarize";
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some(sameStep)) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} already has a summarize task in flight`,
      );
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const run = await this.runs.create({
      projectId,
      ticketId: null,
      step: "summarize",
      route,
      routeSkips: routeSkips(resolved),
      tier: resolved.tier,
      deadline: new Date(
        this.now().getTime() + DIGEST_SUMMARY_RUN.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt,
      maxTurns: DIGEST_SUMMARY_RUN.maxTurns,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find(sameStep)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        null,
        repo,
        `Started a summarize task (${route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /**
   * A deployment's post-deploy check (AI-188: M6.7, ADR-0159), started by `VerificationService`: no
   * ticket, read-only, the `verify` step's route (fast tier), `VERIFY_RUN`'s turns and deadline.
   * Refused while paused, at the quota reserve, at the project's dial or the global cap, with a
   * post-deploy check in flight in the project, or when builds are off; the service then leaves the
   * deployment waiting. One per project in flight; the oldest wins a race (ADR-0079).
   */
  async requestVerify(
    projectId: string,
    input: {
      deployment: Deployment;
      ticketIds: string[];
      prompt: string;
      quota: Partial<Record<string, QuotaLevel>>;
    },
  ): Promise<Run> {
    if (!this.executor || !this.verifyResults) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    if (project.paused) throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    if (!project.buildEnabled) {
      throw new DomainError("not_buildable", `builds are off for project ${project.key}`);
    }
    if (input.ticketIds.length === 0 || input.ticketIds.length > VERIFY_LIMITS.tickets) {
      throw new DomainError("invalid_field", "a post-deploy check takes 1 to 50 tickets");
    }
    const resolved = resolveRoute("verify", "fast", await this.routingOf(projectId));
    if (!resolved.route || resolved.route.harness !== "claude-code") {
      const why = resolved.route
        ? `its route is ${resolved.route.harness}; the post-deploy check runs only on claude-code`
        : skippedText(resolved.skipped);
      throw new DomainError(
        "no_route",
        `no usable post-deploy check route in the ${resolved.tier} tier: ${why}`,
      );
    }
    const route = resolved.route;
    if (
      PROVIDER_BILLING[route.provider] === "subscription" &&
      input.quota[route.provider] === "pause"
    ) {
      throw new DomainError("quota_reserve", `${route.provider} is at its quota reserve`);
    }
    const sameStep = (r: Run) => r.ticketId === null && r.step === "verify";
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some(sameStep)) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} already has a post-deploy check in flight`,
      );
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new DomainError(
        "run_limit",
        `project ${project.key} is at its agent-tasks-at-once dial`,
      );
    }
    if (everywhere.length >= cap) {
      throw new DomainError("run_limit", "the cap on agent tasks across all projects is reached");
    }
    const run = await this.runs.create({
      projectId,
      ticketId: null,
      step: "verify",
      route,
      routeSkips: routeSkips(resolved),
      tier: resolved.tier,
      deadline: new Date(this.now().getTime() + VERIFY_RUN.timeoutMinutes * 60_000).toISOString(),
      prompt: input.prompt,
      maxTurns: VERIFY_RUN.maxTurns,
      deploymentId: input.deployment.id,
      verifyTicketIds: input.ticketIds,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find(sameStep)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        null,
        repo,
        `Started a post-deploy check (${route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /**
   * The integrator (AI-857, ADR-0352): one `integrate` task on the epic, read-only, that runs the
   * project's e2e command on the latest default branch. The `verify` step's caps: refused while
   * paused, at the quota brake or reserve, at the project's dial or the global cap, at the spend
   * cap, while GitHub's API limit is used up, with no e2e command, or when builds are off. One
   * per epic in flight; the oldest wins a race (ADR-0079). Never retried on its own.
   */
  async requestIntegration(projectId: string, epicId: string): Promise<Run> {
    const { project, epic, repo, command } = await this.integrationTarget(projectId, epicId);
    const { resolved, route } = await this.integrationRoute(projectId);
    const sameStep = (r: Run) => r.ticketId === epic.id && r.step === "integrate";
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some(sameStep)) {
      throw new DomainError(
        "invalid_transition",
        `an integrator task for ${epic.key} is in flight`,
      );
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new SlotFull(`project ${project.key} is at its agent-tasks-at-once dial`, [
        `limit: ${project.runsAtOnce}`,
      ]);
    }
    if (everywhere.length >= cap) {
      throw new SlotFull("the cap on agent tasks across all projects is reached", [
        `limit: ${cap}`,
      ]);
    }
    const children = await this.tracker.listTickets(projectId, { parentId: epic.id });
    const keys = children
      .filter((t) => t.stage === "done")
      .map((t) => t.key)
      .slice(0, INTEGRATE_PROMPT_TICKETS);
    const run = await this.runs.create({
      projectId,
      ticketId: epic.id,
      step: "integrate",
      route,
      routeSkips: routeSkips(resolved),
      tier: resolved.tier,
      deadline: new Date(
        this.now().getTime() + INTEGRATE_RUN.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt: integratePrompt(project, repo, epic, keys, command),
      maxTurns: INTEGRATE_RUN.maxTurns,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find(sameStep)?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new SlotFull(`project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        epic,
        repo,
        `Started the integrator (${route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }

  /** The integrator's project, epic, repo and e2e command, or the refusal (AI-857). */
  private async integrationTarget(projectId: string, epicId: string) {
    if (!this.executor) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const epic = await this.tracker.getTicket(projectId, epicId);
    if (!epic || epic.type !== "epic") throw notFound("epic", epicId);
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    if (!project.buildEnabled) {
      throw new DomainError("not_buildable", `builds are off for project ${project.key}`);
    }
    // R-AI-670: the stored command is checked again where it is used.
    const command = E2eCommand.safeParse(project.e2eCommand);
    if (!command.success || command.data === "") {
      throw new DomainError("invalid_field", `project ${project.key} has no e2e command`);
    }
    if (project.paused) throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    this.checkGitHubLimit();
    return { project, epic, repo, command: command.data };
  }

  /** The integrator's route on the fast tier, or the cap that refuses it (AI-857). */
  private async integrationRoute(projectId: string) {
    const routing = await this.routingOf(projectId);
    // AI-849: at 90% of a quota cap nothing new starts on its own.
    if (await quotaBrakeReached(this.quota, routing, this.now())) {
      throw new DomainError("quota_reserve", "quota use is at 90% of its cap");
    }
    const resolved = resolveRoute("integrate", "fast", routing);
    if (!resolved.route || resolved.route.harness !== "claude-code") {
      const why = resolved.route
        ? `its route is ${resolved.route.harness}; the integrator runs only on claude-code`
        : skippedText(resolved.skipped);
      throw new DomainError("no_route", `no usable integrator route: ${why}`);
    }
    const route = resolved.route;
    const levels = await subscriptionQuotaLevels(this.quota, routing, this.now());
    if (PROVIDER_BILLING[route.provider] === "subscription" && levels[route.provider] === "pause") {
      throw new DomainError("quota_reserve", `${route.provider} is at its quota reserve`);
    }
    return { resolved, route };
  }
}
