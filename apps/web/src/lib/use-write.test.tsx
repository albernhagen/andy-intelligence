import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useWrite } from "./queries";

/** AI-898: a write frees as soon as the server answers, unless the caller waits for the refetch. */
function setup() {
  const queryClient = new QueryClient();
  let release: () => void = () => {};
  const refetch = new Promise<void>((r) => {
    release = r;
  });
  vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(refetch);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { wrapper, release };
}

describe("useWrite", () => {
  it("GivenARefetchStillPending_WhenTheWriteSucceeds_ThenItResolvesWithoutWaiting", async () => {
    const { wrapper, release } = setup();
    const { result } = renderHook(() => useWrite(async () => "ok"), { wrapper });
    await expect(result.current.mutateAsync(undefined)).resolves.toBe("ok");
    release();
  });

  it("GivenAwaitRefetch_WhenTheWriteSucceeds_ThenItWaitsForTheRefetch", async () => {
    const { wrapper, release } = setup();
    const { result } = renderHook(
      () => useWrite(async () => "ok", undefined, undefined, { awaitRefetch: true }),
      { wrapper },
    );
    let done = false;
    void result.current.mutateAsync(undefined).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    release();
    await waitFor(() => expect(done).toBe(true));
  });
});
