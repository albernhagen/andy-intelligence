import { describe, expect, it } from "vitest";
import { boardScrollKey, boardViewToReturnTo, noteBoardView } from "./board-scroll";

const at = (href: string) => ({ href, pathname: href.split("?")[0]! });

describe("boardScrollKey (AI-998)", () => {
  it("gives the Stages board and every ticket panel over it one key, search left out", () => {
    expect(boardScrollKey(at("/p/ai?view=needs-you"))).toBe("/p/ai");
    expect(boardScrollKey(at("/p/ai/t/AI-2?view=needs-you"))).toBe("/p/ai");
    expect(boardScrollKey(at("/p/ai/t/AI-3"))).toBe("/p/ai");
  });

  it("keys every other page on its full URL", () => {
    expect(boardScrollKey(at("/p/ai/board/list?view=x"))).toBe("/p/ai/board/list?view=x");
    expect(boardScrollKey(at("/p/ai/inbox"))).toBe("/p/ai/inbox");
    expect(boardScrollKey(at("/p/medi/t/MEDI-1/extra"))).toBe("/p/medi/t/MEDI-1/extra");
  });
});

describe("boardViewToReturnTo (AI-998)", () => {
  it("returns to the List, Plan or In flight view a panel was opened from", () => {
    const router = {};
    noteBoardView(router, at("/p/ai/board/list?view=mine"));
    noteBoardView(router, at("/p/ai/t/AI-2"));
    noteBoardView(router, at("/p/ai/t/AI-3"));
    expect(boardViewToReturnTo(router, "ai")).toBe("/p/ai/board/list?view=mine");
    expect(boardViewToReturnTo(router, "medi")).toBeNull();

    noteBoardView(router, at("/all/board/plan"));
    expect(boardViewToReturnTo(router, "medi")).toBe("/all/board/plan");
  });

  it("closes to Stages when opened from Stages or any other page", () => {
    const router = {};
    expect(boardViewToReturnTo(router, "ai")).toBeNull();
    noteBoardView(router, at("/p/ai/board/in-flight"));
    noteBoardView(router, at("/p/ai"));
    expect(boardViewToReturnTo(router, "ai")).toBeNull();
    noteBoardView(router, at("/p/ai/board/plan"));
    noteBoardView(router, at("/p/ai/inbox"));
    expect(boardViewToReturnTo(router, "ai")).toBeNull();
  });
});
