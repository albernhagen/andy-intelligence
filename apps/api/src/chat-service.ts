import {
  CHAT_LIMITS,
  DEFAULT_ROUTING,
  chatInputTokenBound,
  chatRequestRefusal,
  type ChatEvent,
  type ChatMessage,
  type ChatModel,
  type ChatOutputTool,
  type ChatTurnRequest,
  type ChatUsage,
  type Route,
  type RoutingConfigStore,
  type Run,
  type RunStore,
  type RunUsage,
  type TierKey,
  type ModelCatalog,
} from "@andy/contracts";
import {
  CHAT_STEPS,
  DEFAULT_MODEL_CATALOG,
  catalogPrice,
  pricedModelOf,
  DomainError,
  chatRouteFor,
  isSubscriptionChat,
  effectiveRouting,
  reserveFor,
  settleFor,
  type ChatStep,
  type PricedModel,
  type SpendGate,
  type SpendPrices,
} from "@andy/domain";

/**
 * Chat turns behind the spend caps (AI-423, ADR-0171). Each turn is a run on the chat step's
 * route (`direct` harness; `claude-api` or `openrouter` when paid): resolve the routes
 * (`chatRouteFor`: the step tier's routes in order, AI-650), create the run, reserve its worst
 * case in the spend ledger (ADR-0129), size the output cap and page fetches to the
 * reservation, stream the turn, and settle from the reported usage.
 *
 * Subscription first (AI-461, ADR-0185): when routing lists the `claude-sub` chat route and a
 * subscription model is wired, the turn tries it first as its own run: no reservation, no spend,
 * no web pages. It is passed over (no token, or the turn names hosts and the Claude API is on),
 * or fails before any reply text streamed: the turn then runs on the Claude API route, as a
 * second run. A failure after text streamed is the turn's result (no second answer).
 *
 * Any provider the tier names (AI-650, ADR-0234): the first usable route runs the turn, the next
 * is its fallback. A paid route with no adapter or no key passes the turn on before any run;
 * the run that answers notes the routes passed over in its summary. OpenRouter reads no web
 * pages, and prices come from the model catalog (no price: the run fails before any call).
 *
 * Fails closed: a refused reservation, no price, or a budget too small for a useful reply fails
 * the run before any call. Unknown usage keeps the full reservation. Reply text is untrusted:
 * returned to the caller, never logged or stored on the run.
 */

/** The smallest output cap worth a turn; a reservation that affords less fails the run. */
export const CHAT_MIN_OUTPUT_TOKENS = 1_024;
/** Chat turns in flight per project at once (ADR-0028): a second one is refused, not queued. */
export const CHAT_TURNS_IN_FLIGHT = 1;
/** A chat run's deadline past the turn's own timeout. */
const DEADLINE_MARGIN_MS = 60_000;

export interface ChatTurnCall {
  projectId: string;
  step: ChatStep;
  /**
   * The ticket the turn works on (AI-527: an epic draft), so its panel sees the run in flight and
   * its cost; absent: no ticket, as for every conversation.
   */
  ticketId?: string;
  /** Fixed operator text from our code. */
  system: string;
  messages: ChatMessage[];
  /** Hosts the model may fetch; the caller takes them from Andy's own text, never model output. */
  fetchHosts: string[];
  /** The step's own output ceiling; the reservation may lower it. */
  maxOutputTokens: number;
  /** The step's own fetch ceiling; the reservation may lower it. */
  maxFetches: number;
  /** A ceiling on this turn's spend below the per-task cap (e.g. what a conversation has left). */
  maxMicroUsd?: number;
  /** A tool the model may call to hand back structured output (fixed text from our code). */
  outputTool?: ChatOutputTool;
  onEvent: (event: ChatEvent) => void;
}

export type ChatTurnOutcome =
  /** Chat is off (provider switch or no key): nothing ran or was reserved, except a run when no key. */
  | { kind: "off"; reason: string }
  | {
      kind: "done";
      run: Run;
      text: string;
      stop: "end" | "max_tokens" | "paused" | "refused";
      /** The output tool's input, unchecked (untrusted model output); null when not called. */
      toolInput: unknown;
      /** What the turn cost: settled from usage, or the turn's worst case when usage is unknown. */
      spentMicroUsd: number;
    }
  | {
      kind: "failed";
      run: Run;
      reason: string;
      /** What stays charged: 0 when released, else settled or the turn's worst case. */
      spentMicroUsd: number;
    };

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "chat-service", ...fields }));
}

/** The turn's usage as a run's. */
export function chatRunUsage(usage: ChatUsage, wallMs: number): RunUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    turns: 1,
    wallMs,
  };
}

/**
 * The most fetches (at most `request.maxFetches`) and output tokens (at most
 * `request.maxOutputTokens`) whose worst case fits `budgetMicroUsd`. Fetches go first: each one
 * grows the input bound, so the cap lowers them before it drops the output under the minimum.
 * Null when not even the minimum output fits with no fetches.
 */
export function affordableTurn(
  model: PricedModel,
  request: ChatTurnRequest,
  budgetMicroUsd: number,
): { maxFetches: number; maxOutputTokens: number } | null {
  const minOut = Math.min(CHAT_MIN_OUTPUT_TOKENS, request.maxOutputTokens);
  for (let fetches = request.maxFetches; fetches >= 0; fetches--) {
    const inputTokens = chatInputTokenBound({ ...request, maxFetches: fetches });
    const fits = (out: number) => {
      const cost = reserveFor(model, { kind: "call", inputTokens, maxOutputTokens: out });
      return cost !== null && cost <= budgetMicroUsd;
    };
    if (!fits(minOut)) continue;
    if (fits(request.maxOutputTokens)) {
      return { maxFetches: fetches, maxOutputTokens: request.maxOutputTokens };
    }
    let lo = minOut;
    let hi = request.maxOutputTokens;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
    return { maxFetches: fetches, maxOutputTokens: lo };
  }
  return null;
}

/** A fallback run's note: the routes passed over and why (AI-650), on the run's summary. */
const noteOf = (note: string | null) => (note ? { summary: note } : {});

const busy = () => new DomainError("run_limit", "a chat turn is already running for this project");

/** What each chat provider's adapter lacks when it has no credential. */
const CREDENTIAL: Readonly<Partial<Record<Route["provider"], string>>> = {
  "claude-sub": "the Claude subscription token is not set",
  "claude-api": "the Claude API key is not set",
  openrouter: "the OpenRouter key is not set",
};
const credentialOf = (route: Route) =>
  CREDENTIAL[route.provider] ?? `${route.provider} has no chat adapter on this server`;

/** Each chat provider as a run's error names it. */
const PROVIDER_NAME: Readonly<Partial<Record<Route["provider"], string>>> = {
  "claude-sub": "the Claude subscription",
  "claude-api": "the Claude API",
  openrouter: "OpenRouter",
};

/** Why no route can run: which credential each paid one lacks, else the subscription's. */
const NO_CREDENTIAL = (routes: Route[]) => {
  const paid = [...new Set(routes.filter((r) => !isSubscriptionChat(r)).map(credentialOf))];
  return paid.length > 0 ? paid.join("; ") : CREDENTIAL["claude-sub"]!;
};

/**
 * A route passed the turn on to the next one: `after` is its failed run, when it made one, and
 * `why` says why, for the next run's note.
 */
type FallBack = { kind: "fall_back"; after: string | null; why: string };
const fallBack = (why: string, after: string | null = null): FallBack => ({
  kind: "fall_back",
  after,
  why,
});

export class ChatService {
  constructor(
    private readonly runs: RunStore,
    private readonly model: ChatModel,
    private readonly gate: SpendGate,
    /** The same price source as the gate's: sizes the turn to the reservation. */
    private readonly prices: SpendPrices,
    /** Null: `DEFAULT_ROUTING`, where the Claude API provider is off. */
    private readonly routing: Pick<RoutingConfigStore, "getGlobal" | "getProject"> | null = null,
    private readonly now: () => Date = () => new Date(),
    /** The subscription route's model (AI-461); null: that route is never taken. */
    private readonly subscription: ChatModel | null = null,
    /** The model catalog (AI-477): aliases in routing resolve through it. */
    private readonly catalog: () => Promise<ModelCatalog> = async () => DEFAULT_MODEL_CATALOG,
    /** The OpenRouter route's model (AI-650); null: that route is never taken. */
    private readonly openrouter: ChatModel | null = null,
  ) {}

  /** Providers this service has a chat adapter for (the Claude ones always, as before AI-650). */
  private adapters(): ReadonlySet<Route["provider"]> {
    const providers: Route["provider"][] = ["claude-sub", "claude-api"];
    if (this.openrouter) providers.push("openrouter");
    return new Set(providers);
  }

  /** The route's chat model, or null when this service has none for its provider. */
  private adapterOf(route: Route): ChatModel | null {
    if (route.provider === "claude-sub") return this.subscription;
    if (route.provider === "claude-api") return this.model;
    if (route.provider === "openrouter") return this.openrouter;
    return null;
  }

  private async resolve(projectId: string, step: ChatStep) {
    return chatRouteFor(
      step,
      await this.routingOf(projectId),
      await this.catalog(),
      this.adapters(),
    );
  }

  /** Whether chat is on for the project now, or why not (routing, then each route's credential). */
  async status(
    projectId: string,
    step: ChatStep,
  ): Promise<{ on: true } | { on: false; reason: string }> {
    const resolved = await this.resolve(projectId, step);
    if (resolved.kind === "off") return { on: false, reason: resolved.reason };
    for (const route of resolved.routes) {
      const model = this.adapterOf(route);
      if (model && (await model.available())) return { on: true };
    }
    return { on: false, reason: NO_CREDENTIAL(resolved.routes) };
  }

  /**
   * Runs the turn on the first route that takes it (AI-650): each route but the last may pass it
   * to the next (see `subscriptionTurn` and `paidTurn`); the run that answers notes the routes
   * passed over and why.
   */
  async turn(call: ChatTurnCall): Promise<ChatTurnOutcome> {
    const resolved = await this.resolve(call.projectId, call.step);
    if (resolved.kind === "off") return { kind: "off", reason: resolved.reason };
    const { routes, tier } = resolved;
    const requestFor = (route: Route): ChatTurnRequest => ({
      model: route.model,
      // AI-675: the route's effort level; unset keeps the model's default.
      ...(route.effort ? { effort: route.effort } : {}),
      system: call.system,
      messages: call.messages,
      maxOutputTokens: Math.min(call.maxOutputTokens, CHAT_LIMITS.maxOutputTokens),
      // OpenRouter's route reads no web pages (AI-650): it has no fetch tool.
      fetchHosts: route.provider === "openrouter" ? [] : call.fetchHosts,
      maxFetches:
        route.provider !== "openrouter" && call.fetchHosts.length > 0
          ? Math.min(call.maxFetches, CHAT_LIMITS.maxFetches)
          : 0,
    });
    for (const route of routes) {
      const refused = chatRequestRefusal(requestFor(route));
      if (refused) throw new DomainError("invalid_field", `chat turn: ${refused}`);
    }
    if ((await this.chatRunsInFlight(call.projectId)).length >= CHAT_TURNS_IN_FLIGHT) throw busy();

    let after: string | null = null;
    const passed: string[] = [];
    for (const [i, route] of routes.entries()) {
      const canFallBack = i < routes.length - 1;
      const note =
        passed.length > 0
          ? `Ran on ${route.provider}/${route.model} after ${passed.join("; ")}.`
          : null;
      const request = requestFor(route);
      const outcome: ChatTurnOutcome | FallBack = isSubscriptionChat(route)
        ? await this.subscriptionTurn(
            call,
            request,
            route,
            tier,
            routes[i + 1] ?? null,
            after,
            note,
          )
        : await this.paidTurn(call, request, route, tier, canFallBack, after, note);
      if (outcome.kind !== "fall_back") return outcome;
      if (outcome.after) after = outcome.after;
      passed.push(`${route.provider}/${route.model} ${outcome.why}`);
    }
    return { kind: "off", reason: NO_CREDENTIAL(routes) };
  }

  /**
   * The turn on the subscription route, or `fall_back` when the next route should run it instead
   * (a next route and: no subscription model or token, the turn names hosts and the next route is
   * the Claude API, or it failed before any reply text streamed). Nothing is reserved or charged; the run's cost is an estimate at
   * the Claude API's list prices.
   */
  private async subscriptionTurn(
    call: ChatTurnCall,
    request: ChatTurnRequest,
    route: Route,
    tier: TierKey,
    /** The route that runs the turn when this one passes it on; null: none. */
    next: Route | null,
    after: string | null,
    note: string | null,
  ): Promise<ChatTurnOutcome | FallBack> {
    const canFallBack = next !== null;
    const model = this.subscription;
    // Web pages are the Claude API's (fetched by Anthropic, ADR-0171): the subscription has none,
    // so a turn that names hosts goes to the Claude API when it is next (OpenRouter has none).
    if (next?.provider === "claude-api" && call.fetchHosts.length > 0) {
      return fallBack("was passed over: the turn names web pages");
    }
    if (!model || !(await model.available())) {
      return canFallBack
        ? fallBack(`was skipped: ${credentialOf(route)}`)
        : { kind: "off", reason: NO_CREDENTIAL([route]) };
    }
    const run = await this.startRun(call, route, tier, after);
    let streamed = false;
    try {
      await this.runs.update(run.id, { status: "running", ...noteOf(note) }, ["queued"]);
      const sentAt = this.now();
      const result = await model.turn(
        {
          ...request,
          fetchHosts: [],
          maxFetches: 0,
          ...(call.outputTool ? { outputTool: call.outputTool } : {}),
        },
        (event) => {
          streamed = true;
          call.onEvent(event);
        },
      );
      const wallMs = Math.max(0, this.now().getTime() - sentAt.getTime());
      if (result.outcome !== "ok") {
        const why =
          result.outcome === "off" ? "the Claude subscription token is not set" : result.reason;
        const passOn = canFallBack && !streamed;
        const ranBy = next
          ? `; ${PROVIDER_NAME[next.provider] ?? next.provider} ran it instead`
          : "";
        const failed = await this.endFailed(
          run,
          `the subscription chat turn failed: ${why}${passOn ? ranBy : ""}`,
          { startedAt: sentAt.toISOString() },
        );
        return passOn
          ? fallBack(`failed: ${why}`, run.id)
          : { kind: "failed", run: failed, reason: why, spentMicroUsd: 0 };
      }
      const usage = result.usage ? chatRunUsage(result.usage, wallMs) : null;
      // The API list price for the same model: what the turn would have cost (AI-477 catalog).
      const listed = catalogPrice(await this.catalog(), route.model);
      const list = listed ? pricedModelOf(listed) : null;
      const estimate = list && usage ? settleFor(list, usage) : null;
      const ended = await this.runs.update(
        run.id,
        {
          status: "succeeded",
          startedAt: sentAt.toISOString(),
          endedAt: this.now().toISOString(),
          usage,
          tokensIn: result.usage?.inputTokens ?? null,
          tokensOut: result.usage?.outputTokens ?? null,
          costUsd: estimate === null ? null : estimate / 1_000_000,
          costIsEstimate: true,
          stoppedAtCap: result.stop === "max_tokens",
        },
        ["running"],
      );
      log("INFO", "chat turn done", {
        runId: run.id,
        step: call.step,
        model: route.model,
        provider: route.provider,
      });
      return {
        kind: "done",
        run: ended,
        text: result.text,
        stop: result.stop,
        toolInput: result.toolInput,
        spentMicroUsd: 0,
      };
    } catch (err) {
      log("ERROR", "subscription chat turn broke", { runId: run.id, error: String(err) });
      const reason = `the chat turn broke: ${err instanceof Error ? err.message : String(err)}`;
      const failed = await this.endFailed(run, reason);
      return canFallBack && !streamed
        ? fallBack("broke", run.id)
        : { kind: "failed", run: failed, reason, spentMicroUsd: 0 };
    }
  }

  /**
   * Creates the turn's run, then checks again now it exists: of two that raced past the first
   * check, only the oldest keeps going; the newer fails before any reservation (ADR-0028).
   */
  private async startRun(
    call: ChatTurnCall,
    route: Route,
    tier: TierKey,
    /**
     * The subscription run this turn falls back from: it has ended, so it never counts as ahead,
     * even when its failed status could not be written (it would block its own fallback).
     */
    after: string | null = null,
  ): Promise<Run> {
    const run = await this.runs.create({
      projectId: call.projectId,
      ticketId: call.ticketId ?? null,
      step: call.step,
      route,
      tier,
      deadline: new Date(
        this.now().getTime() + CHAT_LIMITS.timeoutMs + DEADLINE_MARGIN_MS,
      ).toISOString(),
      prompt: null,
      maxTurns: 1,
      attempt: 1,
      retryOf: null,
    });
    const ahead = (await this.chatRunsInFlight(call.projectId))
      .filter((r) => r.id !== run.id && r.id !== after)
      .filter((r) => {
        const [mine, theirs] = [run.createdAt ?? "", r.createdAt ?? ""];
        return theirs < mine || (theirs === mine && r.id < run.id);
      });
    if (ahead.length >= CHAT_TURNS_IN_FLIGHT) {
      await this.endFailed(run, busy().message);
      throw busy();
    }
    return run;
  }

  /**
   * The turn on a paid route (`claude-api`, `openrouter`): reserved, sized to the reservation,
   * settled from usage at the catalog price. With `canFallBack`, a route with no adapter or no
   * credential passes the turn on before any run; once a run starts, it is the turn's result
   * (a second paid call could bill twice).
   */
  private async paidTurn(
    call: ChatTurnCall,
    request: ChatTurnRequest,
    route: Route,
    tier: TierKey,
    canFallBack: boolean,
    after: string | null,
    note: string | null,
  ): Promise<ChatTurnOutcome | FallBack> {
    const chatModel = this.adapterOf(route);
    if (canFallBack && (!chatModel || !(await chatModel.available()))) {
      return fallBack(`was skipped: ${credentialOf(route)}`);
    }
    if (!chatModel) return { kind: "off", reason: credentialOf(route) };
    const run = await this.startRun(call, route, tier, after);

    let budget: number;
    let reserved: number;
    try {
      const reservation = await this.gate.reserve(run);
      budget = reservation.budgetMicroUsd;
      reserved = reservation.entry.reservedMicroUsd;
    } catch (err) {
      return this.fail(run, err instanceof Error ? err.message : String(err));
    }
    if (call.maxMicroUsd !== undefined) budget = Math.min(budget, Math.max(0, call.maxMicroUsd));

    const model = await this.prices(route).catch(() => null);
    const sized = model ? affordableTurn(model, request, budget) : null;
    // A turn's worst case: what a kept reservation charges a caller's own cap (`maxMicroUsd`).
    const worstCase = Math.min(reserved, budget);
    const spentOf = (u: RunUsage | null) =>
      model && u ? (settleFor(model, u) ?? worstCase) : worstCase;
    if (!sized) {
      const reason = model
        ? "no paid call: the spend left for this turn affords no useful reply"
        : `no paid call: no price for ${route.provider}/${route.model}`;
      return this.fail(run, reason);
    }

    // From here every throw ends as a failed run, never a stranded reservation.
    let sent = false;
    let usage: RunUsage | null = null;
    let done: Omit<Extract<ChatTurnOutcome, { kind: "done" }>, "kind">;
    try {
      await this.runs.update(run.id, { status: "running", ...noteOf(note) }, ["queued"]);
      const sentAt = this.now();
      sent = true;
      const result = await chatModel.turn(
        { ...request, ...sized, ...(call.outputTool ? { outputTool: call.outputTool } : {}) },
        call.onEvent,
      );
      const wallMs = Math.max(0, this.now().getTime() - sentAt.getTime());
      if (result.outcome === "off") {
        sent = false;
        return this.fail(run, `no paid call: ${credentialOf(route)}`);
      }
      const startedAt = sentAt.toISOString();
      if (result.outcome === "error") {
        if (!result.billed) {
          // Nothing billed: startedAt stays null, so the reservation is released.
          sent = false;
          return this.fail(run, `the chat turn failed: ${result.reason}`);
        }
        usage = result.usage ? chatRunUsage(result.usage, wallMs) : null;
        return this.fail(
          run,
          `the chat turn failed: ${result.reason}`,
          { startedAt },
          usage,
          spentOf(usage),
        );
      }
      usage = result.usage ? chatRunUsage(result.usage, wallMs) : null;
      const micro = model && usage ? settleFor(model, usage) : null;
      const ended = await this.runs.update(
        run.id,
        {
          status: "succeeded",
          startedAt,
          endedAt: this.now().toISOString(),
          usage,
          tokensIn: result.usage?.inputTokens ?? null,
          tokensOut: result.usage?.outputTokens ?? null,
          costUsd: micro === null ? null : micro / 1_000_000,
          costIsEstimate: true,
          stoppedAtCap: result.stop === "max_tokens",
        },
        ["running"],
      );
      done = {
        run: ended,
        text: result.text,
        stop: result.stop,
        toolInput: result.toolInput,
        spentMicroUsd: micro ?? worstCase,
      };
    } catch (err) {
      log("ERROR", "chat turn broke", { runId: run.id, error: String(err) });
      return this.fail(
        run,
        `the chat turn broke: ${err instanceof Error ? err.message : String(err)}`,
        sent ? { startedAt: this.now().toISOString() } : {},
        sent ? usage : undefined,
        sent ? spentOf(usage) : 0,
      );
    }
    await this.closeSpend(run.id, done.run, usage);
    log("INFO", "chat turn done", {
      runId: run.id,
      step: call.step,
      model: route.model,
      provider: route.provider,
    });
    return { kind: "done", ...done };
  }

  private async chatRunsInFlight(projectId: string): Promise<Run[]> {
    return (await this.runs.listActive(projectId)).filter((r) =>
      (CHAT_STEPS as readonly string[]).includes(r.step),
    );
  }

  private async closeSpend(runId: string, run: Run | null, usage?: RunUsage | null) {
    try {
      await this.gate.close(runId, run, usage);
    } catch (err) {
      log("ERROR", "chat spend close failed; it stays reserved", { runId, error: String(err) });
    }
  }

  /**
   * Fails the run, then closes its spend: `usage` undefined releases it when nothing was sent,
   * null keeps it in full, else it settles at the usage.
   */
  private async fail(
    run: Run,
    reason: string,
    patch: object = {},
    usage?: RunUsage | null,
    spentMicroUsd = 0,
  ): Promise<ChatTurnOutcome> {
    const ended = await this.markFailed(run, reason, patch);
    await this.closeSpend(run.id, ended, usage);
    return { kind: "failed", run: ended ?? run, reason, spentMicroUsd };
  }

  /** Fails a run that reserved nothing (a subscription turn, or one refused before reserving). */
  private async endFailed(run: Run, reason: string, patch: object = {}): Promise<Run> {
    return (await this.markFailed(run, reason, patch)) ?? run;
  }

  /** The failed run as stored, or null when the write failed (logged). */
  private async markFailed(run: Run, reason: string, patch: object): Promise<Run | null> {
    log("WARNING", "chat turn failed", { runId: run.id, step: run.step, reason });
    try {
      return await this.runs.update(
        run.id,
        {
          status: "failed",
          endedAt: this.now().toISOString(),
          error: reason.slice(0, 2000),
          ...patch,
        },
        ["queued", "running"],
      );
    } catch (err) {
      log("ERROR", "chat run unwritable; its spend stays reserved", {
        runId: run.id,
        error: String(err),
      });
      return null;
    }
  }

  private async routingOf(projectId: string) {
    if (!this.routing) return effectiveRouting(DEFAULT_ROUTING, null, projectId);
    const [global, project] = await Promise.all([
      this.routing.getGlobal(),
      this.routing.getProject(projectId),
    ]);
    return effectiveRouting(global, project, projectId);
  }
}
