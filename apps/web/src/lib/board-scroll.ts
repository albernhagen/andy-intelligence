/**
 * AI-998: the board keeps its scroll while a ticket panel opens, switches and closes.
 *
 * The router resets the window to the top on every navigation, and the ticket panel is a route
 * under the Stages board (`/p/ai/t/AI-2` over `/p/ai`). With scroll restoration on, positions are
 * kept per key: the board and every panel over it share one key (search left out, so a filter or
 * view chip keeps the place too), so the board never moves under the panel. Every other page
 * keys on its full URL and still starts at the top when first opened.
 *
 * List, Plan and In flight open a ticket over Stages, so the panel's close returns to the view it
 * was opened from; its key then restores that view's scroll.
 */

import type { AnyRouter } from "@tanstack/react-router";

interface Place {
  pathname: string;
  href: string;
}

const PANEL = /^(\/p\/[^/]+)\/t\/[^/]+\/?$/;
const STAGES = /^\/p\/[^/]+\/?$/;
// Plan (AI-1291) is its own page, but its epic rows open tickets over Stages too.
const OTHER_VIEW = /^\/(?:p\/([^/]+)|all)\/(?:board\/(?:list|in-flight|ideas)|milestones)\/?$/;

/** The scroll restoration key: one per board page, with its ticket panels folded in. */
export function boardScrollKey(location: Place): string {
  const board = PANEL.exec(location.pathname)?.[1];
  if (board) return board;
  if (STAGES.test(location.pathname)) return location.pathname.replace(/\/$/, "");
  return location.href;
}

/** Each router's last board view other than Stages, or null once another page shows. */
const lastView = new WeakMap<object, Place | null>();

/** Called on every resolved navigation: a ticket panel keeps the view it was opened from. */
export function noteBoardView(router: object, location: Place): void {
  if (PANEL.test(location.pathname)) return;
  lastView.set(router, OTHER_VIEW.test(location.pathname) ? location : null);
}

/** Notes each resolved navigation on `router`; returns it, so its inferred type is unchanged. */
export function watchBoardViews<TRouter extends AnyRouter>(router: TRouter): TRouter {
  router.subscribe("onResolved", (event) => noteBoardView(router, event.toLocation));
  return router;
}

/**
 * Where the panel's close goes: the Ideas, List, Plan or In flight view it was opened from (this
 * project's or All projects'), else null for the Stages board.
 */
// `unknown`: the panel's route params come back untyped (TicketPage's router type is circular).
export function boardViewToReturnTo(router: object, projectId: unknown): string | null {
  const view = lastView.get(router);
  if (!view) return null;
  const project = OTHER_VIEW.exec(view.pathname)?.[1];
  return project === undefined || project === projectId ? view.href : null;
}
