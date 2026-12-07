import { MutationCache, QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { toast } from "@/components/ui/toast";
import { errorText } from "@/lib/api";
import { TOAST_VIEWPORT_ATTR } from "@/lib/toast-viewport";

/** How long a screen gets to show a failed write itself before the toast does. */
export const SHOWN_CHECK_MS = 100;

/**
 * An error its hook already says (its own toast), so the net stays out. Decided per error, not per
 * mutation: any other failure from the same hook still gets the net. Without it a hook's own toast
 * and the net's both fired when the screen that showed the error unmounted within `SHOWN_CHECK_MS`.
 */
export class SaidError extends Error {}

/**
 * The app's one query client (AI-449: no silent buttons). Every failed write is seen: when the
 * screen that made it doesn't show the failure's message, a toast does. Screens keep their own
 * error lines; the toast is the net under the ones that forgot.
 */
export function makeQueryClient(config: QueryClientConfig = {}): QueryClient {
  return new QueryClient({
    ...config,
    mutationCache: new MutationCache({
      onError: (error) => {
        if (!(error instanceof SaidError)) reportUnlessShown(error);
      },
    }),
  });
}

let deciding = 0;

/** Failed writes whose net is still waiting `SHOWN_CHECK_MS`; e2e waits for none (AI-599). */
export function errorReportsPending(): number {
  return deciding;
}

function reportUnlessShown(error: unknown) {
  deciding++;
  setTimeout(() => {
    deciding--;
    if (typeof document === "undefined") return;
    const message = error instanceof Error ? error.message : String(error);
    if (shownOnScreen([message, errorText(error)])) return;
    toast({ title: "That didn't work", description: errorText(error), tone: "destructive" });
  }, SHOWN_CHECK_MS);
}

/** A toast, or the hidden copy Radix adds for a second while a screen reader announces one. */
const NOT_THE_SCREEN = `[${TOAST_VIEWPORT_ATTR}], [role="status"][aria-live]`;

/**
 * True when a piece of text on the page, outside the toasts, is exactly one of `lines`. A whole
 * piece, not a part: "Not found" inside an unrelated sentence is not the failure being shown.
 */
function shownOnScreen(lines: string[]): boolean {
  const wanted = new Set(lines.map((l) => l.trim()).filter(Boolean));
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!wanted.has(node.textContent?.trim() ?? "")) continue;
    if (!node.parentElement?.closest(NOT_THE_SCREEN)) return true;
  }
  return false;
}
