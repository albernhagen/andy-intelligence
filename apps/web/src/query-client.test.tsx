import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider, useMutation } from "@tanstack/react-query";
import { Toaster, resetToasts } from "@/components/ui/toast";
import { WriteProgress } from "@/components/WriteProgress";
import { ApiError } from "@/lib/api";
import { SAYS_ITS_ERRORS, SHOWN_CHECK_MS, makeQueryClient } from "@/lib/query-client";

/** AI-449: no silent buttons. A failed write is always seen; a write in flight shows a cue. */

function Write({
  fn,
  showsError,
  saysItsErrors,
}: {
  fn: () => Promise<unknown>;
  showsError?: boolean;
  saysItsErrors?: boolean;
}) {
  const write = useMutation({
    mutationFn: fn,
    ...(saysItsErrors && { meta: { [SAYS_ITS_ERRORS]: true } }),
  });
  return (
    <>
      <button onClick={() => write.mutate()}>Save</button>
      {showsError && write.error && <p role="alert">{write.error.message}</p>}
    </>
  );
}

function renderWrite(props: Parameters<typeof Write>[0]) {
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <WriteProgress />
      <Write {...props} />
      <Toaster />
    </QueryClientProvider>,
  );
}

const settle = () => act(() => new Promise((r) => setTimeout(r, SHOWN_CHECK_MS + 50)));

afterEach(() => resetToasts());

describe("makeQueryClient", () => {
  it("GivenAScreenThatHidesTheFailure_WhenAWriteFails_ThenAToastShowsTheApisMessage", async () => {
    renderWrite({
      fn: () => Promise.reject(new ApiError(409, "Changed since you opened it", ["title"])),
    });

    screen.getByRole("button", { name: "Save" }).click();

    expect(await screen.findByText("That didn't work")).toBeTruthy();
    expect(screen.getByText("Changed since you opened it: title")).toBeTruthy();
  });

  it("GivenAScreenThatShowsTheFailure_WhenAWriteFails_ThenNoToastRepeatsIt", async () => {
    renderWrite({
      fn: () => Promise.reject(new Error("Paused by the spend cap")),
      showsError: true,
    });

    screen.getByRole("button", { name: "Save" }).click();
    expect((await screen.findByRole("alert")).textContent).toBe("Paused by the spend cap");
    await settle();

    expect(screen.queryByText("That didn't work")).toBeNull();
  });

  it("GivenAWriteThatSaysItsOwnErrors_WhenItFailsUnshown_ThenTheNetAddsNoToast", async () => {
    renderWrite({ fn: () => Promise.reject(new Error("Already toasted")), saysItsErrors: true });

    screen.getByRole("button", { name: "Save" }).click();
    await settle();

    expect(screen.queryByText("That didn't work")).toBeNull();
  });

  it("GivenUnrelatedTextThatContainsTheMessage_WhenAWriteFails_ThenTheToastStillShows", async () => {
    render(<p>Not found: nothing matches that filter.</p>);
    renderWrite({ fn: () => Promise.reject(new Error("Not found")) });

    screen.getByRole("button", { name: "Save" }).click();

    expect(await screen.findByText("That didn't work")).toBeTruthy();
  });

  it("GivenTheSameFailureAlreadyInAToast_WhenTheWriteFailsAgain_ThenASecondToastShows", async () => {
    renderWrite({ fn: () => Promise.reject(new Error("No runner online")) });

    screen.getByRole("button", { name: "Save" }).click();
    await screen.findByText("No runner online");
    screen.getByRole("button", { name: "Save" }).click();

    await waitFor(() => expect(screen.getAllByText("No runner online")).toHaveLength(2));
  });

  it("GivenAWriteThatSucceeds_WhenItSettles_ThenNoToastShows", async () => {
    renderWrite({ fn: () => Promise.resolve("ok") });

    screen.getByRole("button", { name: "Save" }).click();
    await settle();

    expect(screen.queryByText("That didn't work")).toBeNull();
  });
});

describe("WriteProgress", () => {
  it("GivenAWriteInFlight_WhenItSettles_ThenTheBarShowsOnlyMeanwhile", async () => {
    let finish = () => {};
    renderWrite({ fn: () => new Promise<void>((r) => (finish = r)) });
    expect(screen.queryByRole("progressbar")).toBeNull();

    screen.getByRole("button", { name: "Save" }).click();
    expect(await screen.findByRole("progressbar", { name: "Saving" })).toBeTruthy();
    await act(async () => finish());

    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
  });
});
