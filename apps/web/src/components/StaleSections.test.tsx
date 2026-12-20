import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StaleSections } from "./StaleSections";

type Page = { data?: { readable: boolean; page: string; sections: unknown[] } };
const pages = vi.hoisted((): Record<"product" | "architecture", Page> => ({
  product: {},
  architecture: {},
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: string }) => <a>{children}</a>,
}));
vi.mock("@/lib/doc-page-queries", () => ({
  useSections: (_id: string, page: "product" | "architecture") => pages[page],
}));

const never = (id: string) => ({ id, state: "present", kind: "file", lastConfirmed: null });

describe("StaleSections (AI-778)", () => {
  beforeEach(() => {
    pages.product = {};
    pages.architecture = {};
  });

  it("GivenReadablePages_WhenRendered_ThenStaleSectionsFromBothAreListed", () => {
    pages.product = {
      data: { readable: true, page: "product", sections: [never("product.users")] },
    };
    pages.architecture = {
      data: { readable: true, page: "architecture", sections: [never("architecture.data")] },
    };
    render(<StaleSections projectId="ai" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("GivenAnUnreadablePage_WhenRendered_ThenItsSectionsAreLeftOut", () => {
    pages.product = {
      data: { readable: false, page: "product", sections: [never("product.users")] },
    };
    render(<StaleSections projectId="ai" />);
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("GivenNothingLoadedOrStale_WhenRendered_ThenNothingShows", () => {
    render(<StaleSections projectId="ai" />);
    expect(screen.queryByRole("region")).toBeNull();
  });
});
