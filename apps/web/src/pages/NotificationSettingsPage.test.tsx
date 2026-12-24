import { InMemoryNotifyLedger, type Notice } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";
import { hourLabel } from "./NotificationSettingsPage";

stubResizeObserver();

/** AI-558: Settings → Phone and email, the daily digest's controls, against the in-process API. */

async function open(withEmail: boolean) {
  const sent: Notice[] = [];
  const ledger = new InMemoryNotifyLedger();
  const h = renderApp("/settings/notifications", {
    email: withEmail
      ? {
          notifier: { notify: async (n: Notice) => void sent.push(n) },
          ledger,
          flushQueue: null,
          appUrl: "http://localhost",
        }
      : undefined,
  });
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.queryClient.invalidateQueries();
  const digest = await screen.findByRole("region", { name: "Daily digest" });
  return { h, digest, sent, ledger };
}

describe("hourLabel", () => {
  it.each([
    [0, "12 AM"],
    [7, "7 AM"],
    [12, "12 PM"],
    [23, "11 PM"],
  ])("GivenHour %i_WhenLabelled_Then %s", (hour, label) => {
    expect(hourLabel(hour)).toBe(label);
  });
});

describe("Settings → Phone and email (daily digest)", () => {
  it("GivenEmailIsConfigured_WhenOpened_ThenTheDigestIsOnAtSevenMountain", async () => {
    const { digest } = await open(true);
    const toggle = await within(digest).findByRole("switch", { name: "Daily digest" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    const hour = within(digest).getByLabelText<HTMLSelectElement>("Send at");
    expect(hour.value).toBe("7");
    expect(within(digest).getByText("Hour of day, Mountain time.")).toBeTruthy();
    expect(within(digest).getByText(/Next: /)).toBeTruthy();
  });

  it("GivenAndyPicksAnHourAndTurnsItOff_WhenSaved_ThenTheLedgerHoldsBoth", async () => {
    const { h, digest, ledger } = await open(true);
    const hour = await within(digest).findByLabelText<HTMLSelectElement>("Send at");
    await waitFor(() => expect(hour.disabled).toBe(false));
    fireEvent.change(hour, { target: { value: "9" } });
    await waitFor(async () => expect((await ledger.get())?.digest?.hour).toBe(9));
    await h.user.click(within(digest).getByRole("switch", { name: "Daily digest" }));
    await waitFor(async () => expect((await ledger.get())?.digest?.enabled).toBe(false));
    expect(await within(digest).findByText(/Off\./)).toBeTruthy();
  });

  it("GivenNothingWaits_WhenSendNowIsPressed_ThenItSaysWhyNothingWent", async () => {
    const { h, digest, sent } = await open(true);
    await h.user.click(await within(digest).findByRole("button", { name: "Send digest now" }));
    expect(await within(digest).findByText(/nothing is waiting on you/)).toBeTruthy();
    expect(sent).toHaveLength(0);
  });

  it("GivenEmailIsNotConfigured_WhenOpened_ThenTheStepsShowAndTheControlsAreOff", async () => {
    const { digest } = await open(false);
    const steps = screen.getByRole("link", { name: "email setup steps" });
    expect(steps.getAttribute("href")).toMatch(/email-notifications\.md$/);
    const toggle = within(digest).getByRole("switch", { name: "Daily digest" });
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(within(digest).queryByRole("button", { name: "Send digest now" })).toBeNull();
  });
});
