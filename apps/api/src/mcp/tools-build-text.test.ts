import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it } from "vitest";
import type { ToolDeps } from "./tool-deps";
import { registerCoreTools } from "./tools-core";

/** The `build` tool as `tools/list` gives it. Listing calls nothing, so no dependency is needed. */
async function buildTool() {
  const server = new McpServer({ name: "test", version: "1" });
  registerCoreTools(server, {} as ToolDeps, () => Promise.reject(new Error("not called")));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  return (await client.listTools()).tools.find((t) => t.name === "build");
}

it("GivenTheToolList_WhenBuildIsRead_ThenUpdateFromMainNamesEveryFlagItAccepts (AI-1547)", async () => {
  const build = await buildTool();
  const input = build?.inputSchema.properties?.updateFromMain as { description?: string };
  for (const text of [build?.description, input.description]) {
    expect(text).toContain("`sync_cap`");
    expect(text).toContain("`sync_stopped`");
    expect(text).toMatch(/fix task (that failing tests stopped|whose checks failed in test files)/);
    expect(text).toContain("its second try on a stronger model");
  }
});
