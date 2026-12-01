import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Linkify } from "./Linkify";

const links = (text: string) => {
  const { container } = render(
    <p>
      <Linkify>{text}</Linkify>
    </p>,
  );
  return { container, anchors: [...container.querySelectorAll("a")] };
};

describe("Linkify", () => {
  it("links http(s) URLs, keeps the text around them and drops trailing punctuation", () => {
    const { container, anchors } = links(
      "See https://ridgereader.com/a?b=1. And http://x.example.com, too",
    );
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
      "https://ridgereader.com/a?b=1",
      "http://x.example.com",
    ]);
    expect(container.textContent).toBe(
      "See https://ridgereader.com/a?b=1. And http://x.example.com, too",
    );
    for (const a of anchors) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    }
  });

  it("never links other schemes or markup", () => {
    const { container, anchors } = links(
      'javascript:alert(1) <a href="https://evil.example">x</a> data:text/html,hi',
    );
    expect(anchors.map((a) => a.getAttribute("href"))).toEqual(["https://evil.example"]);
    expect(container.innerHTML).not.toContain('<a href="javascript');
    expect(container.textContent).toContain('<a href="');
  });
});
