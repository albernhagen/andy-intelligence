import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ALL_CLEAR_PROJECTS, InboxAllClear } from "./AllClear";

const projects = vi.hoisted(() => ({
  value: { isPending: false, isError: false, data: [] as { id: string; key: string }[] },
}));
const fetched = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("@/lib/queries", () => ({ useProjects: () => projects.value }));
vi.mock("@/lib/api", () => ({ useApi: () => ({}), unwrap: (x: unknown) => x }));
vi.mock("@/lib/live", () => ({ useLivePoll: () => ({}) }));
vi.mock("@tanstack/react-router", () => ({ Link: () => null }));
vi.mock("@tanstack/react-query", () => ({
  useQueries: ({ queries }: { queries: { queryKey: [string, string] }[] }) => {
    fetched.ids = queries.map((q) => q.queryKey[1]);
    return queries.map(() => ({ isPending: false, isError: false, data: [] }));
  },
}));

/** AI-544 review: the all-clear never says "Nothing is running." without having read. */
describe("InboxAllClear", () => {
  it("GivenAllProjectsAndTheProjectListPending_WhenRendered_ThenItSaysChecking", () => {
    projects.value = { isPending: true, isError: false, data: [] };
    render(<InboxAllClear />);
    expect(screen.getByText("Checking…")).toBeTruthy();
    expect(screen.queryByText("Nothing is running.")).toBeNull();
  });

  it("GivenAllProjectsAndTheProjectListFailed_WhenRendered_ThenItSaysItCouldntRead", () => {
    projects.value = { isPending: false, isError: true, data: [] };
    render(<InboxAllClear />);
    expect(screen.getByText(/Couldn't read what runs/)).toBeTruthy();
  });

  it("GivenMoreProjectsThanTheCap_WhenRendered_ThenOnlyTheCapIsReadAndItSaysSo", () => {
    const many = Array.from({ length: ALL_CLEAR_PROJECTS + 2 }, (_, i) => ({
      id: `p${i}`,
      key: `P${i}`,
    }));
    projects.value = { isPending: false, isError: false, data: many };
    render(<InboxAllClear />);
    expect(fetched.ids).toHaveLength(ALL_CLEAR_PROJECTS);
    expect(screen.getByText("Nothing is running.")).toBeTruthy();
    expect(screen.getByText(/first 10 of 12 projects/)).toBeTruthy();
  });
});
