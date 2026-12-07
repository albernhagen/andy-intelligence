import { notifyManager, type QueryClient } from "@tanstack/react-query";
import { errorReportsPending } from "@/lib/query-client";

/**
 * AI-599: specs wait on what the app is doing, never on a clock. The e2e entry (main.tsx) calls
 * this once, and `window.__appIdle()` then says whether any request is in flight: a query, a
 * write (mutation), any other fetch (a chat stream), or a failed write whose toast is still
 * deciding whether the screen showed the error (query-client.ts), or a query or write result not
 * yet handed to the components that show it (React Query batches those on a timer, so a control
 * can still hold "saving" after the write ended: AI-579). e2e/settle.ts waits on it.
 */
declare global {
  interface Window {
    __appIdle?: () => boolean;
  }
}

export function exposeAppIdle(queryClient: QueryClient) {
  let inFlight = 0;
  const fetch = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    inFlight++;
    try {
      return await fetch(...args);
    } finally {
      inFlight--;
    }
  };
  // The same zero timer React Query uses, counted.
  let notifying = 0;
  notifyManager.setScheduler((callback) => {
    notifying++;
    setTimeout(() => {
      notifying--;
      callback();
    }, 0);
  });
  window.__appIdle = () =>
    inFlight === 0 &&
    notifying === 0 &&
    queryClient.isFetching() === 0 &&
    queryClient.isMutating() === 0 &&
    errorReportsPending() === 0;
}
