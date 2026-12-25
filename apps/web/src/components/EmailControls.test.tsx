import { InMemoryNotifyLedger, type Notice } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";

/**
 * AI-77, AI-1238: Settings → Notifications → Needs-you email, one switch per project, against the
 * in-process API.
 */

async function open(
  email?: NonNullable<Parameters<typeof renderApp>[1]>["email"],
  emailKeyInvalid?: boolean,
) {
  const h = renderApp("/settings/notifications", { email, emailKeyInvalid });
  await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await h.tracker.createProject({ name: "Medi", key: "MEDI" });
  await h.queryClient.invalidateQueries();
  const section = await screen.findByRole("region", { name: "Needs-you email" });
  return { h, section };
}

describe("Needs-you email on Settings → Notifications", () => {
  it("GivenEmailIsNotConfigured_WhenThePageOpens_ThenEachProjectsSwitchIsOffWithTheStepsAbove", async () => {
    const { section } = await open();
    expect(await screen.findByText(/Email is not configured/)).toBeTruthy();
    const steps = screen.getByRole("link", { name: "email setup steps" });
    expect(steps.getAttribute("href")).toMatch(/docs\/runbooks\/email-notifications\.md$/);
    for (const name of ["Andy Intelligence", "Medi"]) {
      const box = await within(section).findByRole("switch", { name });
      expect(box.getAttribute("aria-checked")).toBe("false");
      expect((box as HTMLButtonElement).disabled).toBe(true);
    }
    expect(within(section).queryByRole("button", { name: "Send test email" })).toBeNull();
  });

  it("GivenTheKeyIsInvalid_WhenThePageOpens_ThenItSaysSoAndTheSwitchesStayOff", async () => {
    const { section } = await open(undefined, true);
    expect(await screen.findByText(/the Resend API key is invalid/)).toBeTruthy();
    const box = await within(section).findByRole("switch", { name: "Medi" });
    expect((box as HTMLButtonElement).disabled).toBe(true);
  });

  it("GivenEmailIsConfigured_WhenAndyTurnsOneProjectOffAndSendsATest_ThenOnlyThatProjectSavesAndOneTestGoesOut", async () => {
    const sent: Notice[] = [];
    const { h, section } = await open({
      notifier: { notify: async (n: Notice) => void sent.push(n) },
      ledger: new InMemoryNotifyLedger(),
      flushQueue: null,
      appUrl: "http://localhost",
    });
    expect(await within(section).findByText(/0 of 20 sent today/)).toBeTruthy();
    const box = await within(section).findByRole("switch", { name: "Andy Intelligence" });
    expect(box.getAttribute("aria-checked")).toBe("true");

    await h.user.click(box);
    await waitFor(async () =>
      expect((await h.tracker.getProject("ai"))?.emailNotifications).toBe(false),
    );
    expect((await h.tracker.getProject("medi"))?.emailNotifications).toBe(true);

    await h.user.click(within(section).getByRole("button", { name: "Send test email" }));
    expect(await within(section).findByText(/1 of 20 sent today/)).toBeTruthy();
    expect(sent.map((n) => n.title)).toEqual(["andy-intelligence: test email"]);
  });

  it.each(["/p/ai/settings#notifications", "/p/ai/settings/notifications"])(
    "GivenTheOldProjectNotificationsLink_%s_WhenItOpens_ThenItLandsOnSettingsNotifications",
    async (url) => {
      const h = renderApp(url);
      await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
      await h.queryClient.invalidateQueries();
      await waitFor(() => expect(h.router.state.location.pathname).toBe("/settings/notifications"));
    },
  );
});
