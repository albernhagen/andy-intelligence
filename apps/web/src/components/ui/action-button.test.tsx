import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { ActionButton } from "@/components/ui/action-button";
import { expectTokensOnly } from "@/test/tokens";

function Harness({
  write,
  done = "Saved",
  onDone,
}: {
  write: (n: number) => Promise<string>;
  done?: string | false | ((data: string) => string);
  onDone?: (data: string) => void;
}) {
  const save = useMutation({ mutationFn: write });
  return (
    <>
      <ActionButton mutation={save} variables={7} pending="Saving…" done={done} onDone={onDone}>
        Save
      </ActionButton>
      <ActionButton mutation={save} variables={8} pending="Saving…" done="Other saved">
        Other
      </ActionButton>
    </>
  );
}

function show(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

describe("ActionButton", () => {
  it("GivenASlowWrite_WhenClicked_ThenItSaysPendingAndDisablesEveryButtonOnTheMutation", async () => {
    let finish: (v: string) => void = () => undefined;
    const write = vi.fn(() => new Promise<string>((r) => (finish = r)));
    show(<Harness write={write} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    const busy = await screen.findByRole("button", { name: "Saving…" });
    expect(busy).toHaveProperty("disabled", true);
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: "Other" })).toHaveProperty("disabled", true);
    expect(write).toHaveBeenCalledWith(7, expect.anything());
    finish("ok");
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "Saved");
  });

  it("GivenAWriteThatSucceeds_WhenClicked_ThenOnlyTheClickedButtonShowsDoneAndOnDoneRuns", async () => {
    const onDone = vi.fn();
    const { container } = show(
      <Harness
        write={(n) => Promise.resolve(`#${n}`)}
        done={(d) => `Saved ${d}`}
        onDone={onDone}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved #7")).toBeTruthy();
    expect(screen.queryByText("Other saved")).toBeNull();
    expect(onDone).toHaveBeenCalledWith("#7");
    expectTokensOnly(container.innerHTML);
  });

  it("GivenAWriteTheApiRefuses_WhenClicked_ThenItsErrorShowsBesideTheButton", async () => {
    show(<Harness write={() => Promise.reject(new Error("Ticket is archived"))} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Ticket is archived");
    expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("GivenDoneFalse_WhenTheWriteSucceeds_ThenNoLineIsAdded", async () => {
    show(<Harness write={() => Promise.resolve("ok")} done={false} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false),
    );
    expect(screen.queryByRole("status")).toBeNull();
  });
});
