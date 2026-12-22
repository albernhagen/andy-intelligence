import { useLiveStatus } from "@/lib/live";
import type { Scope } from "@/lib/scope";

/**
 * "Updates delayed" (AI-9): shown on every page while polls can't reach the API, cleared by the
 * next one that does. Mounting it starts the live-update watchers and the change-signal listener
 * for `scope` (AI-842), so the shell mounts it once.
 */
export function LiveUpdatesBanner({ scope }: { scope: Scope }) {
  const { delayed } = useLiveStatus(scope);
  if (!delayed) return null;
  return (
    <p
      role="status"
      className="border-b border-border bg-attention/20 px-4 py-1.5 text-xs text-attention sm:px-6"
    >
      Updates delayed: can&apos;t reach the server. Retrying; this page may be out of date.
    </p>
  );
}
