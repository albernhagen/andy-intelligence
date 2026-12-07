/**
 * The one place the app starts motion from script (AI-598). CSS motion stops under reduced motion
 * in index.css, but a scroll's `behavior: "smooth"` or an `element.animate()` call ignores that
 * media query, so screens were captured mid-scroll (AI-594). Lint refuses both outside this file.
 */

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** True when the user (or the e2e config) asks for reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(REDUCED_MOTION).matches
  );
}

/** Scrolls `el` into view: smoothly, or at once under reduced motion. */
export function scrollIntoViewGently(
  el: Element,
  options: Omit<ScrollIntoViewOptions, "behavior"> = {},
): void {
  el.scrollIntoView({ ...options, behavior: prefersReducedMotion() ? "auto" : "smooth" });
}

/** Runs a Web Animation on `el`, or nothing under reduced motion or without the API (jsdom). */
export function animateGently(
  el: Element,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): void {
  if (typeof el.animate !== "function" || prefersReducedMotion()) return;
  // eslint-disable-next-line no-restricted-syntax -- the one Web Animation, gated on motion
  el.animate(keyframes, options);
}
