// Part of the run service (AI-1117: the weekly Improve task, kept apart from tasks.ts's size).
import { notFound, type Run } from "@andy/contracts";
import { DomainError } from "../errors";
import { IMPROVE_RUN } from "../improve-weekly";
import { PROVIDER_BILLING } from "../provider-billing";
import { countsForDial, type RunResult } from "./shared";
import { RunAgentTasks } from "./tasks";

export abstract class RunImproveTasks extends RunAgentTasks {
  /** Hands a finished Improve task's result and the PRs the executor opened to `ImproveService`. */
  protected async applyImproveResult(
    run: Run,
    result: RunResult,
  ): Promise<{ summary: string } | { error: string }> {
    if (!this.improve) return { error: "Improve tasks aren't wired on this instance" };
    const { output, improvePullRequests = [], agentFilesPullRequest = null } = result;
    return this.improve.applyRun(run, output, improvePullRequests, agentFilesPullRequest);
  }

  /**
   * The weekly Improve task (AI-1117, ADR-0520), started only by `ImproveService`'s pass, which
   * claims the week first: no ticket, read-only on the project's first repo, its Weekly reviews
   * tier, IMPROVE_RUN's turns and deadline, never retried. Refused unless its route is on the
   * subscription (no API key spend), with no usable route, while paused, with an Improve task in
   * flight, at the project's dial or the global cap; the spend caps apply.
   */
  async requestImprove(projectId: string, prompt: string): Promise<Run> {
    if (!this.executor || !this.improve) {
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    if (project.paused) throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const resolved = await this.agentRoute(projectId, "improve", "strong");
    if (PROVIDER_BILLING[resolved.route.provider] !== "subscription") {
      throw new DomainError(
        "not_acceptable",
        `the Improve task runs on the subscription only; its route is ${resolved.route.provider}`,
      );
    }
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(projectId);
    const active = everywhere.filter((r) => r.projectId === projectId);
    if (active.some((r) => r.step === "improve")) {
      throw new DomainError("run_limit", `an improve task for ${project.key} is in flight`);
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
      step: "improve",
      route: resolved.route,
      tier: resolved.tier,
      routeSkips: resolved.skips,
      deadline: new Date(this.now().getTime() + IMPROVE_RUN.timeoutMinutes * 60_000).toISOString(),
      prompt,
      maxTurns: IMPROVE_RUN.maxTurns,
    });
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === projectId);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find((r) => r.step === "improve")?.id === run.id;
    if (!won) {
      await this.dropDuplicate(run.id);
      throw new DomainError("run_limit", `project ${project.key} has no free agent task slot`);
    }
    // A refusal fails the run inside reserveSpend.
    const budget = await this.reserveSpend(run);
    try {
      return await this.dispatchRun(
        run,
        null,
        repo,
        `Started an improve task (${run.route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
  }
}
