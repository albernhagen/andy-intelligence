import type { QuotaStatus } from "@andy/contracts";
import { WINDOW_LABEL } from "@/components/QuotaGauge";
import { ClearQuotaIdle } from "@/components/ClearQuotaIdle";
import { useNeedsYou, useQuota } from "@/lib/queries";

function atLevel(status: QuotaStatus): string {
  return status.windows
    .filter((w) => w.level === status.level)
    .map((w) => `${WINDOW_LABEL[w.window]} ${Math.round(w.usedPct ?? 0)}%`)
    .join(", ");
}

type Inbox = NonNullable<ReturnType<typeof useNeedsYou>["data"]>;

const blocksAll = (inbox: Inbox) => inbox.criticalBlockers.some((b) => b.cause === "quota_paused");

/**
 * Shown when there is something to know (AI-335 review, AI-328): an unknown reading is said once,
 * by the header gauge. Persistent while the level holds; there is no dismiss control
 * (§7). Wraps at 390 px (AI-176). The levels are the lowest any project has, so at pause
 * some projects are held and others may still work (AI-1497): this says so, with the clear (AI-74).
 * Once every project is held it is a blocker (AI-901), and the blocking banner shows it instead. A failed fetch counts as unknown, so it shows no banner either.
 */
export function QuotaBanner() {
  const quota = useQuota();
  const needsYou = useNeedsYou();
  if (quota.isPending) return null;
  const status = quota.data;
  if (status?.level !== "warn" && status?.level !== "pause") return null;
  const paused = status.level === "pause";
  // Until the inbox is read, whether this blocks all work isn't known: say nothing yet.
  if (paused && (!needsYou.data || blocksAll(needsYou.data))) return null;
  return (
    <p
      role="alert"
      className="border-b border-border bg-attention/20 px-4 py-1.5 text-sm font-medium break-words text-attention sm:px-6"
    >
      {paused
        ? `Some projects are held by their Claude quota level (lowest ${status.pausePct}%): ${atLevel(status)}.`
        : `Claude quota past the warning level (${status.warnPct}%): ${atLevel(status)}.`}
      {paused && <ClearQuotaIdle />}
    </p>
  );
}
