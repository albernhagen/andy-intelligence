import { createContext, useContext } from "react";
import type { ChatAnchorRef } from "@andy/contracts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/*
 * AI-647: what opens the shell's chat drawer (`ChatDrawer.tsx`) from any screen, and the
 * "Chat about this" button. Its own module, free of router imports, so any page can use it.
 */

/** The one starter "Chat about this" offers (AI-647). */
export const CHAT_STARTER = "Explain this and suggest a fix";

export interface ChatTarget {
  projectId: string;
  anchor: ChatAnchorRef;
  /** Opened from a Needs-you item: an empty conversation offers `CHAT_STARTER`. */
  starter: boolean;
}

export const OpenChatContext = createContext<((target: ChatTarget) => void) | null>(null);

/** Opens the shell's drawer; a no-op outside `ChatProvider` (a page rendered alone in a test). */
export function useOpenChat(): (target: ChatTarget) => void {
  return useContext(OpenChatContext) ?? (() => {});
}

/**
 * "Chat about this" on a Needs-you item (AI-647): opens the drawer on `anchor` with the starter
 * offered; nothing sends until Andy clicks it or writes his own.
 */
export function ChatAboutThis({
  projectId,
  anchor,
  className,
}: {
  projectId: string;
  anchor: ChatAnchorRef;
  className?: string;
}) {
  const open = useOpenChat();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn("h-11 sm:h-8", className)}
      onClick={() => open({ projectId, anchor, starter: true })}
    >
      Chat about this
    </Button>
  );
}
