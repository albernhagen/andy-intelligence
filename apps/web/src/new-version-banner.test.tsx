import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { NewVersionBanner } from "@/components/NewVersionBanner";
import { readDeployedVersion, useReloadOnReturn } from "@/lib/deploy-version";

/** AI-705: an open tab offers a reload once a deploy replaced the app it loaded. */

const answer = (version: unknown, ok = true) =>
  ({ ok, json: async () => ({ status: "ok", version }) }) as Response;

function mount(fetcher: typeof fetch) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <NewVersionBanner fetcher={fetcher} />
    </QueryClientProvider>,
  );
  return client;
}

/** AI-1236: the reload-on-return rule alone, with a stand-in reload. */
function Probe({ live, at = 0, reload }: { live: boolean; at?: number; reload: () => void }) {
  useReloadOnReturn({ live, checkedAt: at }, document, reload);
  return null;
}

/** A controlled field, as the app's message boxes are: React keeps defaultValue equal to value. */
function Draft() {
  const [text, setText] = useState("");
  return <textarea aria-label="Message" value={text} onChange={(e) => setText(e.target.value)} />;
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
}

describe("NewVersionBanner", () => {
  it("GivenTheSameVersion_WhenCheckedAgain_ThenNoBanner", async () => {
    const fetcher = vi.fn(async () => answer("rev-1"));
    const client = mount(fetcher);
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await act(() => client.refetchQueries({ queryKey: ["deployed-version"] }));
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("GivenANewDeploy_WhenCheckedAgain_ThenReloadIsOffered", async () => {
    let version = "rev-1";
    const fetcher = vi.fn(async () => answer(version));
    const client = mount(fetcher);
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    version = "rev-2";
    await act(() => client.refetchQueries({ queryKey: ["deployed-version"] }));
    expect(await screen.findByText(/A new version of the app is live/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });

  it("GivenANewDeploy_WhenFoundWhileTheAppStaysInFront_ThenItDoesNotReloadByItself", () => {
    const reload = vi.fn();
    const { rerender } = render(<Probe live={false} reload={reload} />);
    rerender(<Probe live at={Date.now()} reload={reload} />);
    expect(reload).not.toHaveBeenCalled();
  });

  it("GivenTheAppComesBack_WhenTheFirstCheckAfterFindsANewDeploy_ThenItReloads", () => {
    const reload = vi.fn();
    const { rerender } = render(<Probe live={false} reload={reload} />);
    setVisibility("hidden");
    setVisibility("visible");
    rerender(<Probe live at={Date.now() + 60_000} reload={reload} />);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("GivenTheFirstCheckAfterReturnFindsNothing_WhenALaterCheckFindsADeploy_ThenTheBannerAsks", () => {
    const reload = vi.fn();
    const { rerender } = render(<Probe live={false} reload={reload} />);
    setVisibility("hidden");
    setVisibility("visible");
    rerender(<Probe live={false} at={Date.now() + 1} reload={reload} />);
    rerender(<Probe live at={Date.now() + 300_000} reload={reload} />);
    expect(reload).not.toHaveBeenCalled();
  });

  it("GivenTheBannerWasAlreadyLive_WhenTheAppComesBack_ThenItReloads", () => {
    const reload = vi.fn();
    render(<Probe live at={1} reload={reload} />);
    setVisibility("hidden");
    setVisibility("visible");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("GivenUnsentTextInAControlledField_WhenTheAppReturnsToANewDeploy_ThenItDoesNotReload", async () => {
    const reload = vi.fn();
    const { rerender } = render(
      <>
        <Draft />
        <Probe live={false} reload={reload} />
      </>,
    );
    await userEvent.type(screen.getByLabelText("Message"), "half a thought");
    setVisibility("hidden");
    setVisibility("visible");
    rerender(
      <>
        <Draft />
        <Probe live at={Date.now() + 60_000} reload={reload} />
      </>,
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it("GivenAFailedOrOddRead_WhenRead_ThenNullNeverAPrompt", async () => {
    expect(await readDeployedVersion(async () => answer("x", false))).toBeNull();
    expect(await readDeployedVersion(async () => answer(42))).toBeNull();
    expect(
      await readDeployedVersion(async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
  });
});
