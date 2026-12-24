import { useState } from "react";
import { ActionButton, type ButtonMutation } from "@/components/ui/action-button";

/**
 * A send-back or rejection with a required reason: the epic breakdown's Send back (AI-383) and
 * the Reviews page's dismiss use it. It came from the removed project plan's Reject (AI-961).
 * The button starts the caller's write with the typed reason (AI-1128); the caller shows the
 * write's error once, under its other buttons on the same write.
 */
export function RejectControls<TData, TVariables>({
  mutation,
  variables,
  disabled = false,
  action = "Reject",
  pendingLabel = "Sending…",
  inputLabel = "Reason to reject",
  placeholder = "Why reject? (required)",
}: {
  mutation: ButtonMutation<TData, TVariables>;
  /** The write's variables for the typed reason, already trimmed. */
  variables: (reason: string) => TVariables;
  disabled?: boolean;
  action?: string;
  pendingLabel?: string;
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
      <ActionButton
        mutation={mutation as ButtonMutation<TData, unknown>}
        variables={variables(reason.trim())}
        pending={pendingLabel}
        done={false}
        showError={false}
        size="sm"
        variant="outline"
        className="h-11 sm:h-8"
        disabled={disabled || reason.trim() === ""}
      >
        {action}
      </ActionButton>
    </>
  );
}
