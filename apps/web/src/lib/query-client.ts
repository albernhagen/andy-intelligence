import { MutationCache, QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { toast } from "@/components/ui/toast";
import { errorText } from "@/lib/api";
import { TOAST_VIEWPORT_ATTR } from "@/lib/toast-viewport";

/** How long a screen gets to show a failed write itself before the toast does. */
export const SHOWN_CHECK_MS = 100;

/**
 * The app's one query client (AI-449: no silent buttons). Every failed write is seen: when the
 * screen that made it doesn't show the failure's message, a toast does. Screens keep their own
 * error lines; the toast is the net under the ones that forgot.
 */
export function makeQueryClient(config: QueryClientConfig = {}): QueryClient {
  return new QueryClient({
    ...config,
    mutationCache: new MutationCache({ onError: (error) => void reportUnlessShown(error) }),
  });
}

function reportUnlessShown(error: unknown) {
  setTimeout(() => {
    if (typeof document === "undefined") return;
    const message = error instanceof Error ? error.message : String(error);
    if (message && shownOnScreen(message)) return;
    toast({ title: "That didn't work", description: errorText(error), tone: "destructive" });
  }, SHOWN_CHECK_MS);
}

/** A toast, or the hidden copy Radix adds for a second while a screen reader announces one. */
const NOT_THE_SCREEN = `[${TOAST_VIEWPORT_ATTR}], [role="status"][aria-live]`;

/** True when some text on the page, outside the toasts, contains the message. */
function shownOnScreen(message: string): boolean {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.includes(message)) continue;
    if (!node.parentElement?.closest(NOT_THE_SCREEN)) return true;
  }
  return false;
}
