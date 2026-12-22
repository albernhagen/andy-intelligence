# Claude connector (MCP)

Claude desktop works the board through MCP: a tool for every ticket decision the UI offers, under the same rules as the UI. Every tool and what it does: `pnpm reference`.

**How it works:** the control plane serves MCP at `/mcp` behind its own OAuth server (ADR-0039). Claude desktop signs in once as a custom connector, and each tool calls the same API services as the web app.

**How to use:** add `/mcp` to Claude desktop as a custom connector, once per device: [`docs/runbooks/mcp-connector.md`](../runbooks/mcp-connector.md).
