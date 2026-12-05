import { MutationCache, QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { toast } from "@/components/ui/toast";
import { errorText } from "@/lib/api";
import { TOAST_VIEWPORT_ATTR } from "@/lib/toast-viewport";

/** How long a screen gets to show a failed write itself before the toast does. */
export const SHOWN_CHECK_MS = 100;

/**
 * Mutation `meta` key: the hook says every failure itself (a toast of its own, or an inline line),
 * so the net stays out. Without it a hook's own toast and the net's both fired, when the screen
 * that showed the error unmounted within `SHOWN_CHECK_MS`.
 */
export const SAYS_ITS_ERRORS = "saysItsErrors";

/**
 * The app's one query client (AI-449: no silent buttons). Every failed write is seen: when the
 * screen that made it doesn't show the failure's message, a toast does. Screens keep their own
 * error lines; the toast is the net under the ones that forgot.
 */
export function makeQueryClient(config: QueryClientConfig = {}): QueryClient {
  return new QueryClient({
    ...config,
    mutationCache: new MutationCache({
      onError: (error, _vars, _result, mutation) => {
        if (mutation.meta?.[SAYS_ITS_ERRORS] !== true) reportUnlessShown(error);
      },
    }),
  });
}

function reportUnlessShown(error: unknown) {
  setTimeout(() => {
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
