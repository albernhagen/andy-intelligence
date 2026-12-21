import { render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it } from "vitest";
import { OpenAtTop } from "./OpenAtTop";

function Pane({ picked }: { picked: string }) {
  const pane = useRef<HTMLDivElement>(null);
  return (
    <div ref={pane} data-testid="pane">
      <OpenAtTop key={picked} pane={pane} />
      <p>{picked}</p>
    </div>
  );
}

// AI-1045: a row picked low in the list opens its detail at the top, not where the last one was.
describe("OpenAtTop", () => {
  it("GivenAPaneScrolledDown_WhenAnotherRowIsPicked_ThenThePaneOpensAtItsTop", () => {
    const { getByTestId, rerender } = render(<Pane picked="a" />);
    const pane = getByTestId("pane");
    pane.scrollTop = 400;
    rerender(<Pane picked="b" />);
    expect(pane.scrollTop).toBe(0);
  });

  it("GivenThePaneScrolledDown_WhenTheSameRowRendersAgain_ThenItKeepsItsPlace", () => {
    const { getByTestId, rerender } = render(<Pane picked="a" />);
    const pane = getByTestId("pane");
    pane.scrollTop = 400;
    rerender(<Pane picked="a" />);
    expect(pane.scrollTop).toBe(400);
  });
});
