import type { Hono } from "hono";
import type { ProjectService, TicketService } from "@andy/domain";
import { z } from "@hono/zod-openapi";
import type { AuthEnv } from "./auth";

/**
 * AI-1088: the parts of a user's action that run on the watchdog queue after the action answered.
 * Each route takes only the invoker's token, as every watchdog route does (`registerRunWatchdog`).
 */

/** A new project's baseline PRs, after the create answered. */
export const BASELINE_PATH = "/projects/:projectId/baseline";
/** A held accept's repair refine, started as the accepting actor (read from the ticket's events). */
export const HELD_ACCEPT_PATH = "/projects/:projectId/tickets/:ticketId/held-accept";
/** A closed ticket's follow-ups; `own` wakes its own project too, `others` only the rest. */
export const TICKET_CLOSED_PATH = "/projects/:projectId/tickets/:ticketId/closed/:wake";

/** Autopilot's ideas review of one project, queued by the hourly stall check (AI-1292). */
export const IDEA_REVIEW_PATH = "/projects/:projectId/idea-review";

export interface FollowUpDeps {
  /** AI-1292: one queued ideas review; its route is absent when unset. */
  ideaReview?: ((projectId: string) => Promise<{ status: string } | null>) | null;
  /** The baseline PRs of a created project; its route is absent when unset. */
  projects?: Pick<ProjectService, "finishRegistered">;
  /** A held accept's repair refine and a closed ticket's follow-ups; absent when unset. */
  tickets?: Pick<TicketService, "finishHeldAccept" | "finishClosed">;
}

/** Checks the invoker's token, then the shared rate limit, as the watchdog routes do. */
export type WatchdogGate = (
  authorization: string | undefined,
  subject: string,
) => Promise<"ok" | "unauthenticated" | "rate_limited">;

const Id = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const REFUSED = { unauthenticated: 401, rate_limited: 429 } as const;

function log(message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity: "INFO", message, component: "run-watchdog", ...fields }));
}

export function registerFollowUps(app: Hono<AuthEnv>, deps: FollowUpDeps, gate: WatchdogGate) {
  registerIdeaReviewCheck(app, deps, gate);
  const projects = deps.projects;
  if (projects) {
    app.post(BASELINE_PATH, async (c) => {
      // The token first, so an unauthenticated caller learns nothing from the path.
      const pass = await gate(c.req.header("authorization"), "baseline");
      if (pass !== "ok") return c.json({ error: pass.replace("_", " ") }, REFUSED[pass]);
      const projectId = Id.safeParse(c.req.param("projectId"));
      if (!projectId.success) return c.json({ error: "not found" }, 404);
      const outcome = await projects.finishRegistered(projectId.data);
      log("queued baseline PRs done", { projectId: projectId.data, outcome });
      return c.json({ outcome }, 200);
    });
  }
  const tickets = deps.tickets;
  if (!tickets) return;
  app.post(HELD_ACCEPT_PATH, async (c) => {
    const pass = await gate(c.req.header("authorization"), "held-accept");
    if (pass !== "ok") return c.json({ error: pass.replace("_", " ") }, REFUSED[pass]);
    const projectId = Id.safeParse(c.req.param("projectId"));
    const ticketId = Id.safeParse(c.req.param("ticketId"));
    if (!projectId.success || !ticketId.success) return c.json({ error: "not found" }, 404);
    const outcome = await tickets.finishHeldAccept(projectId.data, ticketId.data);
    log("queued held accept done", { projectId: projectId.data, ticketId: ticketId.data, outcome });
    return c.json({ outcome }, 200);
  });
  app.post(TICKET_CLOSED_PATH, async (c) => {
    const pass = await gate(c.req.header("authorization"), "ticket-closed");
    if (pass !== "ok") return c.json({ error: pass.replace("_", " ") }, REFUSED[pass]);
    const projectId = Id.safeParse(c.req.param("projectId"));
    const ticketId = Id.safeParse(c.req.param("ticketId"));
    const wake = c.req.param("wake");
    if (!projectId.success || !ticketId.success || (wake !== "own" && wake !== "others")) {
      return c.json({ error: "not found" }, 404);
    }
    const outcome = await tickets.finishClosed(projectId.data, ticketId.data, wake === "own");
    log("queued ticket close done", {
      projectId: projectId.data,
      ticketId: ticketId.data,
      outcome,
    });
    return c.json({ outcome }, 200);
  });
}

/** AI-1292: one Autopilot ideas review, queued by the hourly stall check. */
function registerIdeaReviewCheck(app: Hono<AuthEnv>, deps: FollowUpDeps, gate: WatchdogGate) {
  const ideaReview = deps.ideaReview;
  if (!ideaReview) return;
  app.post(IDEA_REVIEW_PATH, async (c) => {
    const pass = await gate(c.req.header("authorization"), "idea-review");
    if (pass !== "ok") return c.json({ error: pass.replace("_", " ") }, REFUSED[pass]);
    const projectId = Id.safeParse(c.req.param("projectId"));
    if (!projectId.success) return c.json({ error: "not found" }, 404);
    // Re-checks Autopilot and the daily wait, so a late or repeated delivery spends nothing.
    const review = await ideaReview(projectId.data);
    const status = review?.status ?? "skipped";
    log("queued idea review done", { projectId: projectId.data, status });
    return c.json({ status }, 200);
  });
}
