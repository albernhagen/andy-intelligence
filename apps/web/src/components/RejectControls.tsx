import { useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * A send-back or rejection with a required reason: the epic breakdown's Send back (AI-383) and
 * the Reviews page's dismiss use it. It came from the removed project plan's Reject (AI-961).
 */
export function RejectControls({
  decide,
  pending,
  action = "Reject",
  inputLabel = "Reason to reject",
  placeholder = "Why reject? (required)",
}: {
  decide: (reason: string) => void;
  pending: boolean;
  action?: string;
  inputLabel?: string;
  placeholder?: string;
}) {
  const [reason, setReason] = useState("");
  return (
    <>
      <input
        aria-label={inputLabel}
        className="h-11 min-w-48 flex-1 rounded-md border border-border px-2 py-1 text-base sm:h-auto sm:text-sm"
        placeholder={placeholder}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <Button
        size="sm"
        variant="outline"
        className="h-11 sm:h-8"
        disabled={pending || reason.trim() === ""}
        onClick={() => decide(reason.trim())}
      >
        {action}
      </Button>
    </>
  );
}
