# 2026-12-10: One MCP settings tool (AI-780)

MCP's 31 per-setting `set_*` tools became one, `set_setting` (setting name, value, project, reason), with the same checks per setting (ADR-0278). The parity test now compares settings, not tool names: a web setting with no `set_setting` entry fails it. MCP goes from 159 tools to 129.
