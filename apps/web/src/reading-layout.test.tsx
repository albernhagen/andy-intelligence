import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { ReadingLayout } from "@/components/ReadingLayout";

/**
 * AI-986: the outline keeps the section a link opened highlighted while the scroll room left
 * can't lift it to the reading line, even when late content adds a few pixels of room; once the
 * room is enough (the page grew), the section at the line wins. Layout is stubbed: jsdom has none.
 */
const TOPS: Record<string, number> = { overview: -480, features: -40, glossary: 345 };
let scrollHeight = 1408;
let observed: (() => void) | null = null;

beforeEach(() => {
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);
  vi.spyOn(window, "scrollY", "get").mockReturnValue(580);
  vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(() => scrollHeight);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return { top: TOPS[this.id] ?? 0 } as DOMRect;
  });
  HTMLElement.prototype.scrollIntoView = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        observed = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  window.location.hash = "#glossary";
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = "";
  scrollHeight = 1408;
  observed = null;
});

const current = () =>
  screen.getByRole("navigation", { name: "Sections" }).querySelector('[aria-current="location"]')
    ?.textContent;

function page() {
  render(
    <ReadingLayout
      outline={[
        {
          items: [
            { id: "overview", label: "Overview" },
            { id: "features", label: "Features" },
            { id: "glossary", label: "Glossary" },
          ],
        },
      ]}
    >
      {Object.keys(TOPS).map((id) => (
        <section key={id} id={id} />
      ))}
    </ReadingLayout>,
  );
}

describe("ReadingLayout outline highlight", () => {
  it("GivenALinkedSectionAndAFewPixelsOfRoomBelow_WhenShown_ThenItStaysHighlighted", () => {
    // 28 px of room can't lift Glossary (345 px down) to the line at 160 px.
    page();
    expect(current()).toBe("Glossary");
  });

  it("GivenThePageGrowsEnoughToLiftIt_WhenItResizes_ThenTheSectionAtTheLineWins", async () => {
    page();
    expect(current()).toBe("Glossary");

    scrollHeight = 1700; // 320 px of room: Glossary could reach the line, so it no longer wins.
    await act(async () => {
      observed?.();
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    });

    expect(current()).toBe("Features");
  });
});
