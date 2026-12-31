// Part of the run service (AI-727: split from runs.ts).
import {
  ADR_NUMBER_MAX,
  type FixNoPush,
  type Route,
  type Run,
  type RoutedStep,
  type StartFailure,
  type Ticket,
  type TierKey,
} from "@andy/contracts";
import { flagStartFailed } from "../needs-you-reason";
import { highestAdrOnDefaultBranch } from "../adr-numbers";
import { PROVIDER_BILLING } from "../provider-billing";
import { asFixTicket, buildCandidates, buildRoute } from "../builds";
import { DomainError, GitHubLimited, NoRoute, gitHubLimitedUntil } from "../errors";
import { fixRunsOf } from "../fix-cap-note";
import { noPushOf, strongerModelMayCure, type FixEnd } from "../fix-no-push";
import type { FixTarget } from "../fix-prompt";
import {
  PIN_SKIP_PREFIX,
  skippedText,
  type EffectiveRouting,
  type ResolvedRoute,
} from "../route-resolver";
import { chooseRoute, routeAvailability } from "../route-fallback";
import {
  DISPATCH_FAILED_TEXT,
  RUN_START_FAILED_TEXT,
  START_RETRY_WAIT_MS,
  log,
  type RouteFallback,
} from "./shared";
import { RunServiceBase } from "./base";

const STRONGER_THAN_FAST: ReadonlySet<TierKey> = new Set(["frontier", "strong"]);

/**
 * Choosing a run's route, and handing it to the cloud executor.
 */
export abstract class RunDispatch extends RunServiceBase {
  /**
   * The route `step` runs on for this ticket (pass it with its epic's overrides). With
   * `fallback` (a dispatched start, AI-261: M10.14) a route at its quota reserve or refused by
   * the spend gate is skipped; when that leaves none, `quota_reserve` or `spend_cap` is thrown
   * and the ticket isn't flagged: dispatch idles with that reason and tries again later. When no
   * route of its tier is usable for a routing reason the start is refused: unless `quiet`, the
   * ticket gets one comment naming each skipped route and is flagged Needs-you. Dispatch skips a
   * flagged ticket, so the comment isn't repeated; a start by hand after the fix runs it (a
   * build's start clears the flag).
   */
  protected async routeFor(
    ticket: Ticket,
    step: RoutedStep,
    opts: { quiet?: boolean; fallback?: RouteFallback | undefined } = {},
  ): Promise<ResolvedRoute & { route: Route }> {
    const routing = await this.routingOf(ticket.projectId);
    const resolved: ResolvedRoute & { idle?: "quota_reserve" | "spend_cap" | null } = opts.fallback
      ? await this.fallbackRoute(ticket, step, routing, opts.fallback)
      : buildRoute(ticket, routing, step);
    if (resolved.skipped.length > 0) {
      log("INFO", "routes skipped", {
        ticket: ticket.key,
        step,
        tier: resolved.tier,
        skipped: skippedText(resolved.skipped),
      });
    }
    if (resolved.route === null && resolved.idle) {
      throw new DomainError(
        resolved.idle,
        `${ticket.key}: no ${step} route with room in the ${resolved.tier} tier: ${skippedText(resolved.skipped)}`,
      );
    }
    if (resolved.route) return resolved;
    const reason = `no usable route for the ${resolved.tier} tier${resolved.skipped.length > 0 ? `: ${skippedText(resolved.skipped)}` : ""}`;
    // AI-868: the ticket's pin among the unusable routes is fixed on the ticket, not in settings.
    const modelPin = resolved.skipped.some((s) => s.reason.startsWith(PIN_SKIP_PREFIX));
    if (!opts.quiet && !ticket.needsAttention) {
      const startable = step === "refine" || step === "build";
      await flagStartFailed(
        this.tracker,
        ticket,
        `Couldn't start a ${step} task: ${reason}. Fix the routing (Settings) or the ticket's model pin, then start it again from the ticket: auto-build skips it while it needs you.`,
        this.now(),
        {
          code: "no_route",
          ...(startable ? { start: { refusedBy: modelPin ? "model_pin" : "routing", step } } : {}),
        },
      );
    }
    throw new NoRoute(
      step === "refine" ? "not_refinable" : "not_buildable",
      `${ticket.key}: ${reason}`,
      modelPin,
    );
  }

  /**
   * AI-1507: a fix task's route (`asFixTicket`): the fast tier for the PR's first, then the tier
   * its build ran on. Every earlier fix task that reached the executor counts, and so does the
   * update from main whose failed checks this one fixes: it is that update's last try (ADR-0664).
   */
  protected async fixRoute(
    ticket: Ticket,
    target: Pick<FixTarget, "buildRunId" | "pullRequest" | "afterSync">,
    opts: { quiet?: boolean } = {},
  ) {
    const { buildRunId, pullRequest } = target;
    const fixes = fixRunsOf(
      await this.runs.listForTicket(ticket.projectId, ticket.id, "fix"),
      buildRunId,
      buildRunId ? null : pullRequest,
    );
    const triedBefore = fixes.length > 0 || Boolean(target.afterSync);
    const built = triedBefore && buildRunId ? await this.runs.get(buildRunId) : null;
    const routed = asFixTicket(await this.withEpic(ticket), triedBefore, built?.tier);
    return this.routeFor(routed, "fix", opts);
  }

  /**
   * AI-1507: whether the PR's next fix task runs on a stronger tier and another model than `run`,
   * a fix task on the fast tier that just ended. False when that can't be worked out: Andy is asked instead.
   */
  private async nextFixStepsUp(run: Run): Promise<boolean> {
    if (run.tier !== "fast" || !run.fixRun || !run.ticketId) return false;
    try {
      const ticket = await this.requireTicket(run.projectId, run.ticketId);
      const next = await this.fixRoute(ticket, run.fixRun, { quiet: true });
      return STRONGER_THAN_FAST.has(next.tier) && next.route.model !== run.route.model;
    } catch (err) {
      log("WARNING", "next fix route unknown", { runId: run.id, error: String(err) });
      return false;
    }
  }

  /**
   * Why a fix task that just ended pushed nothing (AI-1391), with the one retry it gets. AI-1507:
   * a first fix the fast model couldn't make gets it too, on the build's tier, unless a blocker in
   * its environment stopped it.
   */
  protected async noPushFor(run: Run, end: FixEnd, blocked = false): Promise<FixNoPush | null> {
    const noPush = noPushOf(end);
    if (!noPush || blocked || !strongerModelMayCure(end, noPush)) return noPush;
    return { ...noPush, retry: await this.nextFixStepsUp(run) };
  }

  /**
   * Whether a refusal that waits on Andy's change has cleared (AI-868): builds are on again, or
   * a route of the ticket's tier resolves now (settings saved, pin changed). A cap or dispatch
   * refusal clears with time, which Autopilot's rule counts itself: false here.
   */
  async startCleared(projectId: string, ticket: Ticket, start: StartFailure): Promise<boolean> {
    switch (start.refusedBy) {
      case "builds_off":
        return (await this.tracker.getProject(projectId))?.buildEnabled === true;
      case "routing":
      case "model_pin": {
        const routed = start.step === "refine" ? ticket : await this.withEpic(ticket);
        return buildRoute(routed, await this.routingOf(projectId), start.step).route !== null;
      }
      default:
        return false;
    }
  }

  /** `chooseRoute` over the step's routes with dispatch's quota levels and the spend gate. */
  protected async fallbackRoute(
    ticket: Ticket,
    step: RoutedStep,
    routing: EffectiveRouting,
    fallback: RouteFallback,
  ): Promise<ResolvedRoute & { idle: "quota_reserve" | "spend_cap" | null }> {
    const tier = buildRoute(ticket, routing, step).tier;
    const chosen = await chooseRoute(
      buildCandidates(ticket, routing, step),
      routeAvailability(fallback.levels, routing.providers, (route) =>
        this.spendRefusal(ticket.projectId, route),
      ),
    );
    if (!chosen.route && chosen.idle === "spend_cap" && this.spendGate) {
      // AI-257: no run exists to refuse at `reserve`, so the stop notice is sent from here.
      await this.spendGate.alertStopped(
        ticket.projectId,
        ticket.id,
        chosen.skipped
          .map((s) => s.route)
          .filter((r) => PROVIDER_BILLING[r.provider] === "pay_per_use"),
      );
    }
    return chosen.route
      ? { route: chosen.route, tier, skipped: chosen.skipped, idle: null }
      : { route: null, tier, skipped: chosen.skipped, idle: chosen.idle };
  }

  /** Why the spend gate would refuse a paid task on `route` now, or null (AI-261: M10.14). */
  protected async spendRefusal(projectId: string, route: Route): Promise<string | null> {
    if (!this.spendGate) return "no paid agent task: no spend ledger is configured";
    return this.spendGate.refusal(projectId, route).catch((err: unknown) => {
      log("ERROR", "spend check failed", { projectId, error: String(err) });
      return "no paid agent task: the spend check failed";
    });
  }

  /**
   * AI-924: an Autopilot pass once the limit window after a failed dispatch passed, so its retry
   * comes even when nothing else wakes the project. Best effort: a missing queue or a failed
   * schedule leaves the retry to the next pass (task end, commit on main, deploy).
   */
  private async queueRetryPass(projectId: string): Promise<void> {
    if (!this.watchdog) return;
    const at = new Date(this.now().getTime() + START_RETRY_WAIT_MS + 60_000).toISOString();
    await this.watchdog
      .scheduleCheck({ kind: "autopilot_retry", projectId, at })
      .catch((err: unknown) =>
        log("ERROR", "autopilot retry pass not queued", { projectId, error: String(err) }),
      );
  }

  /** Hands a created run to the executor and records its handle and watchdog. */
  protected async dispatchRun(
    run: Run,
    ticket: Ticket | null,
    repo: string,
    started: string,
    budgetMicroUsd: number | null = null,
  ): Promise<Run> {
    const executor = this.executor;
    if (!executor)
      throw new DomainError("executor_unavailable", "nowhere to run it: connect GitHub first");
    let handle;
    try {
      // AI-917: no call while GitHub's limit is used up; the refusal below queues Andy's start.
      this.checkGitHubLimit();
      handle = await executor.start({
        runId: run.id,
        projectRef: repo,
        ticketRef: ticket?.key ?? null,
        step: run.step,
        route: run.route,
        billingType: PROVIDER_BILLING[run.route.provider],
        budgetMicroUsd,
        instructions: run.prompt ?? "",
        callbackUrl: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const limitedUntil = gitHubLimitedUntil(err, this.now());
      if (limitedUntil) {
        // AI-917: not a failure of the task: it starts again after the reset.
        log("WARNING", "run dispatch waits for GitHub's limit", {
          runId: run.id,
          ticket: ticket?.key,
          until: limitedUntil.toISOString(),
        });
        await this.fail(
          run.id,
          `GitHub's API limit was used up until ${limitedUntil.toISOString()}`,
        );
        throw err instanceof GitHubLimited ? err : new GitHubLimited(limitedUntil);
      }
      log("ERROR", "run dispatch failed", { runId: run.id, ticket: ticket?.key, error: message });
      await this.fail(run.id, `${RUN_START_FAILED_TEXT}: ${message}`);
      await this.queueRetryPass(run.projectId);
      throw new DomainError("dispatch_failed", `${DISPATCH_FAILED_TEXT}: ${message}`);
    }

    let dispatched: Run;
    try {
      dispatched = await this.runs.update(
        run.id,
        {
          executor: handle.executor,
          links: { executorRun: handle.url ?? undefined },
          // AI-1495: it waits for a runner until a check sees its agent job started.
          runnerWaitSince: this.watchdog ? this.now().toISOString() : null,
        },
        ["queued"],
      );
    } catch (err) {
      // The executor run exists but can't be matched to this Run: its callbacks would all be
      // refused. Stop it rather than leave it running unaccounted.
      const message = err instanceof Error ? err.message : String(err);
      log("ERROR", "dispatched run not recorded; cancelling it", {
        runId: run.id,
        externalId: handle.externalId,
        error: message,
      });
      await executor
        .cancel(handle)
        .catch((e: unknown) =>
          log("ERROR", "cancel after a failed record failed", { runId: run.id, error: String(e) }),
        );
      await this.fail(run.id, `started but not recorded: ${message}`);
      throw new DomainError("dispatch_failed", `couldn't record the agent task: ${message}`);
    }
    log("INFO", "run dispatched", {
      runId: run.id,
      ticket: ticket?.key ?? null,
      step: run.step,
      externalId: handle.externalId,
      attempt: run.attempt,
    });
    await this.scheduleWatchdog(dispatched);
    await this.watchRunner(dispatched);
    if (!ticket) return dispatched;
    // Best effort: the run is dispatched and recorded, so a failed comment mustn't read as a
    // failed start (a retry would then be flagged Needs-you while it runs).
    await this.tracker
      .addComment(run.projectId, ticket.id, `${started}: ${handle.url ?? run.id}`, "system")
      .catch((e: unknown) =>
        log("ERROR", "run start comment not written", { runId: run.id, error: String(e) }),
      );
    return dispatched;
  }

  /**
   * The next ADR number for a build run (ADR-0080), reserved atomically on the project's counter:
   * above the highest `NNNN-*.md` in the ADR folder on the default branch and every number
   * reserved before, sessions' holds included (`AdrNumbers`, AI-384). Null, never a guess, when the repo has no ADR files or they can't be listed.
   */
  protected async reserveAdr(projectId: string, repo: string): Promise<number | null> {
    if (!this.codeHost) return null;
    try {
      const highest = await highestAdrOnDefaultBranch(this.codeHost, repo);
      if (highest === null) return null;
      if (highest >= ADR_NUMBER_MAX) return null;
      const next = await this.tracker.reserveAdrNumber(projectId, highest);
      return next <= ADR_NUMBER_MAX ? next : null;
    } catch (err) {
      log("WARNING", "ADR number not reserved", { projectId, repo, error: String(err) });
      return null;
    }
  }
}
