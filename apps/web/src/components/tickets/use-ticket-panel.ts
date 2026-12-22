import { useEffect, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { TOAST_VIEWPORT_ATTR } from "@/lib/toast-viewport";
import { animateGently } from "@/lib/motion";

/**
 * How the ticket panel opens and closes: slide in, Esc, a click outside, and the unsaved-draft
 * guard. Split from `TicketPage.tsx` (AI-1099).
 */

/**
 * Leaving the ticket (Close, Esc, another card, a link, Back, a reload) with unsaved typing asks
 * first; Cancel keeps the panel and the draft. Returns the set the editors register in.
 */
export function useConfirmLeavingDrafts(): Set<string> {
  const [drafts] = useState(() => new Set<string>());
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname &&
      drafts.size > 0 &&
      !window.confirm("Discard your unsaved changes to this ticket?"),
    enableBeforeUnload: () => drafts.size > 0,
  });
  return drafts;
}

/**
 * The panel slides in from the right when it opens (AI-375; design.md "Motion": 180 ms, opacity
 * and transform only, off under reduced motion). Not on switching tickets: the panel stays.
 */
export function useSlideIn(panel: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    animateGently(
      el,
      [
        { transform: "translateX(24px)", opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
  }, [panel]);
}

/** Esc closes the panel, unless a field, an open editor or a menu took it first. */
export function useEscapeToClose(close: () => void) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("input, textarea, select, [role=menu]")) return;
      close();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [close]);
}

/** What a click outside the panel leaves alone: it does its own thing (another card, a link). */
const OWN_ACTION = `a, button, input, textarea, select, label, summary, [role=button], [role=link], [role=option], [role=menuitem], [contenteditable=true], [${TOAST_VIEWPORT_ATTR}]`;
/** Layers above the panel (menus, selects, dialogs): an outside click closes them, not the panel. */
const LAYER =
  "[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-radix-popper-content-wrapper]";

/**
 * A click outside the panel on empty space closes it, as Esc does (AI-474). Links, buttons and
 * fields outside keep their own action (another card opens that ticket), and while a menu or
 * dialog is open the click only dismisses that. Press and release must both land outside, so a
 * text selection dragged out of the panel doesn't close it.
 */
export function useOutsideClickToClose(
  panel: React.RefObject<HTMLElement | null>,
  close: () => void,
) {
  useEffect(() => {
    let pressedOutside = false;
    const outside = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      const el = panel.current;
      if (!target || !el || !target.isConnected || el.contains(target)) return false;
      return !target.closest(OWN_ACTION) && !target.closest(LAYER);
    };
    function onPointerDown(e: PointerEvent) {
      // A hover tooltip isn't a layer to dismiss.
      const layerOpen = [...document.querySelectorAll(LAYER)].some(
        (l) => l !== panel.current && !l.querySelector("[role=tooltip]"),
      );
      pressedOutside = e.button === 0 && !layerOpen && outside(e);
    }
    function onClick(e: MouseEvent) {
      const shouldClose = pressedOutside && !e.defaultPrevented && outside(e);
      pressedOutside = false;
      if (shouldClose) close();
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("click", onClick);
    };
  }, [panel, close]);
}
