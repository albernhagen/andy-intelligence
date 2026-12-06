import { afterEach, describe, expect, it, vi } from "vitest";
import { animateGently, prefersReducedMotion, scrollIntoViewGently } from "./motion";

function setReduced(reduced: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) => ({ matches: reduced && query.includes("reduce") }) as MediaQueryList,
  );
}

function element() {
  const el = document.createElement("div");
  const scrollIntoView = vi.fn();
  const animate = vi.fn();
  Object.assign(el, { scrollIntoView, animate });
  return { el, scrollIntoView, animate };
}

describe("motion honours reduced motion (AI-598)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("scrolls at once under reduced motion", () => {
    setReduced(true);
    const { el, scrollIntoView } = element();
    scrollIntoViewGently(el, { block: "start" });
    expect(prefersReducedMotion()).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "auto" });
  });

  it("scrolls smoothly otherwise", () => {
    setReduced(false);
    const { el, scrollIntoView } = element();
    scrollIntoViewGently(el);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth" });
  });

  it("runs no animation under reduced motion", () => {
    setReduced(true);
    const { el, animate } = element();
    animateGently(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 180 });
    expect(animate).not.toHaveBeenCalled();
  });

  it("animates otherwise", () => {
    setReduced(false);
    const { el, animate } = element();
    animateGently(el, [{ opacity: 0 }], { duration: 180 });
    expect(animate).toHaveBeenCalledWith([{ opacity: 0 }], { duration: 180 });
  });
});
