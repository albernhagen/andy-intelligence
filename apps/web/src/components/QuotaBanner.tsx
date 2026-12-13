import type { QuotaStatus } from "@andy/contracts";
import { WINDOW_LABEL } from "@/components/QuotaGauge";
import { useQuota } from "@/lib/queries";

function atLevel(status: QuotaStatus): string {
  return status.windows
    .filter((w) => w.level === status.level)
    .map((w) => `${WINDOW_LABEL[w.window]} ${Math.round(w.usedPct ?? 0)}%`)
    .join(", ");
}

/**
 * Shown only at warn, when there is something to know (AI-335 review, AI-328): an unknown reading
 * is said once, by the header gauge. Persistent while the level holds; there is no dismiss control
 * (§7). Wraps at 390 px (AI-176). The pause level stops all agent work, so it is a blocker
 * (AI-901): the blocking banner and the inbox's "Blocking all work" row show it, with the clear
 * (AI-74). A failed fetch counts as unknown, so it shows no banner either.
 */
export function QuotaBanner() {
  const quota = useQuota();
  if (quota.isPending) return null;
  const status = quota.data;
  if (status?.level !== "warn") return null;
  return (
    <p
      role="alert"
      className="border-b border-border bg-attention/15 px-4 py-1.5 text-sm font-medium break-words text-attention sm:px-6"
    >
      {`Claude quota past the warning level (${status.warnPct}%): ${atLevel(status)}.`}
    </p>
  );
}
