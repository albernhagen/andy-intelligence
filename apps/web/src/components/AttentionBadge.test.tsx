import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AttentionTicket } from "@andy/domain";
import { AttentionBadge, GroupAttentionBadge } from "./AttentionBadge";

/** AI-1048: one Attention badge whose popover lists each part with its reason. */

const unscored: AttentionTicket = {
  size: null,
  sizeReason: null,
  risk: null,
  riskReason: null,
  confidence: null,
  confidenceReason: null,
  productImpact: null,
  productImpactReason: null,
  architectureImpact: null,
  architectureImpactReason: null,
};

const popover = () =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-attention-popover]");
    expect(el).not.toBeNull();
    return el!;
  });

describe("AttentionBadge", () => {
  it("GivenNoAttention_WhenRendered_ThenNoBadge", () => {
    const { container } = render(
      <AttentionBadge ticket={{ ...unscored, size: "S", confidence: "low" }} />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("GivenMissingPartsAndReasons_WhenFocused_ThenOnlyTheSetPartsShow", async () => {
    render(
      <AttentionBadge
        ticket={{ ...unscored, risk: "medium", riskReason: "a new port", productImpact: "low" }}
      />,
    );
    await userEvent.tab();
    const shown = await popover();
    expect(within(shown).getByText("Attention: medium")).toBeTruthy();
    expect(within(shown).getByText("Risk: medium")).toBeTruthy();
    expect(within(shown).getByText("a new port")).toBeTruthy();
    expect(within(shown).getByText("Product impact: low")).toBeTruthy();
    expect(within(shown).queryByText(/Size|Confidence|Architecture impact/)).toBeNull();
    // A part without a reason has no empty reason line.
    expect(shown.querySelectorAll("dd")).toHaveLength(1);
  });

  it("GivenAReasonWithMarkup_WhenShown_ThenItIsPlainText", async () => {
    const reason = "<b>bold</b> [link](https://evil.example)";
    render(<AttentionBadge ticket={{ ...unscored, risk: "high", riskReason: reason }} />);
    await userEvent.click(screen.getByRole("button", { name: "high attention" }));
    const shown = await popover();
    expect(within(shown).getByText(reason)).toBeTruthy();
    expect(shown.querySelector("b, a")).toBeNull();
  });

  it("GivenTheBadgeInALink_WhenClickedOrEntered_ThenTheLinkGetsNothing", async () => {
    const onClick = vi.fn();
    const onKeyDown = vi.fn();
    render(
      <a href="/t/AI-1" onClick={onClick} onKeyDown={onKeyDown}>
        <AttentionBadge ticket={{ ...unscored, risk: "low" }} />
      </a>,
    );
    const badge = screen.getByRole("button", { name: "low attention" });
    await userEvent.click(badge);
    await popover();
    badge.focus();
    await userEvent.keyboard("{Enter}");
    expect(onClick).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("GivenAnOpenPopover_WhenEscapeIsPressed_ThenItCloses", async () => {
    render(<AttentionBadge ticket={{ ...unscored, risk: "low" }} />);
    await userEvent.tab();
    await popover();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.querySelector("[data-attention-popover]")).toBeNull());
  });
});

describe("GroupAttentionBadge (AI-1050)", () => {
  it("GivenALevel_WhenRendered_ThenItSaysTheHighest", () => {
    render(<GroupAttentionBadge level="high" />);
    const badge = screen.getByText("up to high attention");
    expect(badge.getAttribute("data-attention")).toBe("high");
    expect(badge.getAttribute("title")).toBe("The highest Attention among its tickets");
  });

  it("GivenNull_WhenRendered_ThenNoBadge", () => {
    const { container } = render(<GroupAttentionBadge level={null} />);
    expect(container.textContent).toBe("");
  });
});
