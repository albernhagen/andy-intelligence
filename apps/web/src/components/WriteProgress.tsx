import { useIsMutating } from "@tanstack/react-query";

/**
 * A thin bar along the top of the window while any write is in flight (AI-449: no silent
 * buttons), so a click that started a slow write shows at once, whatever the screen does.
 */
export function WriteProgress() {
  const writing = useIsMutating() > 0;
  if (!writing) return null;
  return (
    <div
      role="progressbar"
      aria-label="Saving"
      className="fixed inset-x-0 top-0 z-[70] h-0.5 animate-pulse bg-primary motion-reduce:animate-none"
    />
  );
}
