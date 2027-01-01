import { ActionButton } from "@/components/ui/action-button";
import { useClearQuotaIdle, useQuota } from "@/lib/queries";

/**
 * Andy's clear of a quota idle (AI-74), beside the idle reason on the settings page and in the
 * quota banner: shown only while a reading holds auto-build at the reserve. The API refuses a
 * second clear of the same reading; the clear is kept with who and when. A 44 px target on phones (AI-176).
 */
export function ClearQuotaIdle() {
  const quota = useQuota();
  const clear = useClearQuotaIdle();
  if (quota.data?.level !== "pause") return null;
  return (
    <span className="ml-3 inline-flex flex-wrap items-center gap-1">
      <ActionButton
        mutation={clear}
        pending="Clearing…"
        done={false}
        variant="outline"
        size="sm"
        className="min-h-11 bg-background px-2 py-0.5 text-xs md:min-h-0 md:h-auto"
        title="Discard the quota reading holding auto-build at the reserve, if you don't believe it. Quota reads unknown until the next agent task reports."
      >
        Clear quota idle
      </ActionButton>
    </span>
  );
}
