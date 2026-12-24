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
  showError,
  disabled,
}: {
  write: (n: number) => Promise<string>;
  done?: string | false | ((data: string) => string);
  onDone?: (data: string) => void;
  showError?: boolean;
  disabled?: boolean;
}) {
  const save = useMutation({ mutationFn: write });
  return (
    <>
      <ActionButton
        mutation={save}
        variables={7}
        pending="Saving…"
        done={done}
        onDone={onDone}
        showError={showError}
        disabled={disabled}
      >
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

  it("GivenShowErrorFalse_WhenTheWriteFails_ThenNoAlertShowsAndOnDoneIsNotCalled", async () => {
    const onDone = vi.fn();
    show(
      <Harness
        write={() => Promise.reject(new Error("Ticket is archived"))}
        showError={false}
        onDone={onDone}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toHaveProperty("disabled", false),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("GivenAWriteThatFails_WhenClicked_ThenOnDoneIsNotCalled", async () => {
    const onDone = vi.fn();
    show(<Harness write={() => Promise.reject(new Error("No"))} onDone={onDone} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("GivenTheCallerDisablesIt_WhenClicked_ThenNoWriteStarts", async () => {
    const write = vi.fn(() => Promise.resolve("ok"));
    show(<Harness write={write} disabled />);

    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveProperty("disabled", true);
    await userEvent.click(save);

    expect(write).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("GivenTwoButtonsOnOneMutation_WhenAFailsThenBFails_ThenOnlyBShowsTheError", async () => {
    const write = vi.fn((n: number) => Promise.reject(new Error(`Refused ${n}`)));
    show(<Harness write={write} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Refused 7");
    await userEvent.click(screen.getByRole("button", { name: "Other" }));

    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.map((a) => a.textContent)).toEqual(["Refused 8"]);
    expect(alerts[0]?.previousElementSibling?.textContent).toBe("Other");
  });

  it("GivenTwoButtonsOnOneMutation_WhenAFailsThenBSucceeds_ThenAShowsNoResult", async () => {
    const write = vi.fn((n: number) =>
      n === 7 ? Promise.reject(new Error("Refused")) : Promise.resolve(`#${n}`),
    );
    show(<Harness write={write} done={(d) => `Saved ${d}`} />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Other" }));

    expect((await screen.findByRole("status")).textContent).toBe("Other saved");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Saved #8")).toBeNull();
  });

  it("GivenAWriteThatFails_WhenClicked_ThenOnFailedRunsAndTheErrorStillShows", async () => {
    const onFailed = vi.fn();
    function Failing() {
      const save = useMutation({ mutationFn: () => Promise.reject(new Error("Offline")) });
      return (
        <ActionButton mutation={save} pending="Saving…" done="Saved" onFailed={onFailed}>
          Save
        </ActionButton>
      );
    }
    show(<Failing />);

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Offline");
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ message: "Offline" }));
  });

  it("GivenASubmitButtonInAForm_WhenEnterIsPressedInAField_ThenTheButtonStartsTheWriteOnce", async () => {
    const write = vi.fn((title: string) => Promise.resolve(title));
    function Form() {
      const save = useMutation({ mutationFn: write });
      return (
        <form onSubmit={(e) => e.preventDefault()}>
          <input aria-label="Title" defaultValue="" />
          <ActionButton
            type="submit"
            mutation={save}
            variables="Fix"
            pending="Saving…"
            done="Saved"
          >
            Save
          </ActionButton>
        </form>
      );
    }
    show(<Form />);

    await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "x{Enter}");

    expect((await screen.findByRole("status")).textContent).toBe("Saved");
    expect(write).toHaveBeenCalledTimes(1);
  });
});
