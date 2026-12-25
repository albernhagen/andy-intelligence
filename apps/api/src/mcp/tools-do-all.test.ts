import { describe, expect, it, vi } from "vitest";
import { registerDoAllTools } from "./tools-do-all";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function setup() {
  const doAll = {
    preview: vi.fn(async () => ({ rows: [], more: 0 })),
    previewSection: vi.fn(async () => ({
      rows: [{ cluster: "merge" }, { cluster: "to_done" }],
      more: 0,
    })),
    previewInbox: vi.fn(async () => ({ rows: [{ cluster: "to_done" }], more: 0 })),
    run: vi.fn(async () => ({ results: [] })),
    runSection: vi.fn(async (..._a: unknown[]) => ({ results: [] })),
  };
  let handler: Handler = async () => ({});
  const server = {
    registerTool: (_n: string, _c: unknown, h: Handler) => {
      handler = h;
    },
  };
  const run = async <T extends object>(fn: () => Promise<T>) => ({
    content: [],
    structuredContent: (await fn()) as Record<string, unknown>,
  });
  const actor = { type: "user", id: "andy" };
  registerDoAllTools(server as never, { doAll, actor } as never, run);
  return {
    doAll,
    call: handler as unknown as (
      a: Record<string, unknown>,
    ) => Promise<{ structuredContent: Record<string, unknown> }>,
  };
}

describe("act_on_group section and inbox scopes", () => {
  it("previews a section without running, and points merges to the web app", async () => {
    const { doAll, call } = setup();
    const r = await call({ section: "merge", project: "ai" });
    expect(doAll.previewSection).toHaveBeenCalledWith(expect.anything(), "merge", "ai");
    expect(doAll.runSection).not.toHaveBeenCalled();
    expect(r.structuredContent.webApp).toMatch(/web app/);
  });

  it("previews the whole inbox without a webApp note when no merge rows", async () => {
    const { doAll, call } = setup();
    const r = await call({ inbox: true });
    expect(doAll.previewInbox).toHaveBeenCalledWith(expect.anything(), null);
    expect(r.structuredContent.webApp).toBeUndefined();
  });

  it("runs only the given ids with pins and clusters, never as web", async () => {
    const { doAll, call } = setup();
    await call({
      section: "act",
      ids: ["a"],
      pins: { a: "p" },
      clusters: { a: "to_done" },
    });
    expect(doAll.runSection).toHaveBeenCalledWith(expect.anything(), {
      section: "act",
      projectId: null,
      ids: ["a"],
      pins: { a: "p" },
      clusters: { a: "to_done" },
    });
    const req = doAll.runSection.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(req.via).toBeUndefined();
  });

  it("keeps a single group as before and rejects two scopes", async () => {
    const { doAll, call } = setup();
    await call({ group: "to_done" });
    expect(doAll.preview).toHaveBeenCalled();
    await expect(call({ group: "to_done", inbox: true })).rejects.toThrow(/Pass one of/);
  });
});
