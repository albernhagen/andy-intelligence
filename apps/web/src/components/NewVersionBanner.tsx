import { Button } from "@/components/ui/button";
import { useNewVersionCheck, useReloadOnReturn } from "@/lib/deploy-version";

/**
 * "A new version is live" (AI-705): shown on every page once a deploy replaced the app this tab
 * loaded, with Reload; coming back to the app after a deploy reloads it (AI-1236). The shell mounts
 * it once.
 */
export function NewVersionBanner({ fetcher }: { fetcher?: typeof fetch }) {
  const check = useNewVersionCheck(fetcher);
  useReloadOnReturn(check);
  if (!check.live) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 border-b border-border bg-primary/10 px-4 py-1.5 text-xs sm:px-6"
    >
      <span>A new version of the app is live. Reload to use it; this tab shows the old one.</span>
      <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
        Reload
      </Button>
    </div>
  );
}
