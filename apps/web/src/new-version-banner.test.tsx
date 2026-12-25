import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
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
function Probe({ live, reload }: { live: boolean; reload: () => void }) {
  useReloadOnReturn(live, document, reload);
  return null;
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

  it("GivenANewDeploy_WhenFoundWhileTheAppStaysInFront_ThenItDoesNotReloadByItself", async () => {
    const reload = vi.fn();
    const { rerender } = render(<Probe live={false} reload={reload} />);
    rerender(<Probe live reload={reload} />);
    expect(reload).not.toHaveBeenCalled();
  });

  it("GivenTheAppComesBackToTheForeground_WhenANewDeployIsFound_ThenItReloads", async () => {
    const reload = vi.fn();
    const { rerender } = render(<Probe live={false} reload={reload} />);
    setVisibility("hidden");
    setVisibility("visible");
    rerender(<Probe live reload={reload} />);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("GivenUnsentTextInAField_WhenTheAppReturnsToANewDeploy_ThenItDoesNotReload", async () => {
    const reload = vi.fn();
    const { rerender } = render(
      <>
        <textarea aria-label="Message" defaultValue="" />
        <Probe live={false} reload={reload} />
      </>,
    );
    screen.getByLabelText<HTMLTextAreaElement>("Message").value = "half a thought";
    setVisibility("hidden");
    setVisibility("visible");
    rerender(
      <>
        <textarea aria-label="Message" defaultValue="" />
        <Probe live reload={reload} />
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
