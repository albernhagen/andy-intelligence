import { useLayoutEffect, type RefObject } from "react";

/**
 * Scrolls the detail pane to its top when it mounts (AI-1045): keyed by the picked row, so every
 * pick, and the row that takes an answered one's place, opens at its headline.
 */
export function OpenAtTop({ pane }: { pane: RefObject<HTMLDivElement | null> }) {
  useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
  }, [pane]);
  return null;
}
