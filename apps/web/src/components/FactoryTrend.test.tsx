import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { FactoryFigure, FactoryTrend } from "@andy/contracts";
import { FactoryTrendPanel } from "./FactoryTrend";

/** AI-1185: CI green on first try shows its 80% target and whether it is met; no other figure. */

const figure = (over: Partial<FactoryFigure>): FactoryFigure => ({
  figure: "reworks",
  better: "lower",
  weeks: [1, 2],
  direction: "flat",
  target: null,
  ...over,
});

const trend = (ci: FactoryFigure["target"]): FactoryTrend => ({
  from: "2026-10-05T00:00:00.000Z",
  to: "2026-12-24T00:00:00.000Z",
  weekStarts: ["2026-12-14T00:00:00.000Z", "2026-12-21T00:00:00.000Z"],
  figures: [
    figure({ figure: "ciGreenFirstTry", better: "higher", weeks: [0.7, 0.9], target: ci }),
    figure({ figure: "reworks" }),
  ],
  failedByCause: [],
  improvements: [],
});

const row = (label: string) => screen.getByRole("row", { name: new RegExp(`^${label}`) });

describe("FactoryTrendPanel targets", () => {
  it("GivenCiTargetMet_WhenRendered_ThenItShowsTheTargetAndMet", () => {
    render(<FactoryTrendPanel factory={trend({ value: 0.8, met: true })} partial={new Set()} />);
    const ci = row("CI green on first try");
    expect(within(ci).getByText("80%")).toBeTruthy();
    expect(within(ci).getByText("Met")).toBeTruthy();
  });

  it("GivenCiTargetMissed_WhenRendered_ThenItShowsBelowTarget", () => {
    render(<FactoryTrendPanel factory={trend({ value: 0.8, met: false })} partial={new Set()} />);
    expect(within(row("CI green on first try")).getByText("Below target")).toBeTruthy();
  });

  it("GivenAFigureWithoutTarget_WhenRendered_ThenItShowsNoTarget", () => {
    render(<FactoryTrendPanel factory={trend({ value: 0.8, met: true })} partial={new Set()} />);
    const rework = row("Rework");
    expect(within(rework).queryByText("Met")).toBeNull();
    expect(within(rework).queryByText("Below target")).toBeNull();
    expect(within(rework).queryByText("80%")).toBeNull();
  });
});
