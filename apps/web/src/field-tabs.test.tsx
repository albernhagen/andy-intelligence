import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** AI-368: Tabs move by arrow keys. */

describe("Tabs", () => {
  function Example() {
    return (
      <Tabs defaultValue="general">
        <TabsList aria-label="Settings">
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="models">Models</TabsTrigger>
        </TabsList>
        <TabsContent value="general">General settings</TabsContent>
        <TabsContent value="models">Model routing</TabsContent>
      </Tabs>
    );
  }

  it("GivenTheActiveTab_WhenArrowRightIsPressed_ThenTheNextTabAndItsPanelShow", async () => {
    const user = userEvent.setup();
    render(<Example />);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "General" }));
    await user.keyboard("{ArrowRight}");

    const models = screen.getByRole("tab", { name: "Models" });
    expect(document.activeElement).toBe(models);
    expect(models.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").textContent).toBe("Model routing");
  });

  it("GivenATab_WhenRendered_ThenItHasAFocusRingAPhoneTargetAndTheSelectedState", () => {
    render(<Example />);
    const cls = screen.getByRole("tab", { name: "General" }).className;

    expect(cls).toContain("focus-visible:outline-ring");
    expect(cls).toContain("h-11");
    expect(cls).toContain("data-[state=active]:bg-selected");
    expect(cls).not.toMatch(/#[0-9a-f]{3,6}|rgb\(|oklch\(|dark:/i);
  });
});
