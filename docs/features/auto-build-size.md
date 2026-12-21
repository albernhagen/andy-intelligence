# Largest auto-build size

A project can limit auto-build to small tickets (AI-725, ADR-0249). Default: any size, so nothing changes until a limit is set.

| Where                         | What it shows                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Ticket status line (web, MCP) | While auto-build is on: "Ready · auto-build skips it: size M is above what auto-build takes (size S only); start it by hand" |
| Project dispatch decision     | `size_held` when that is the only reason no Ready ticket started                                                             |
| Daily digest's next up        | The same reason on a skipped ticket                                                                                          |
| Settings change log           | Every change, with Revert                                                                                                    |

**How it works:** the dispatcher starts a Ready ticket on its own only when its size is at or below the project's **Largest auto-build size**. A larger ticket, or one with no size while a limit is set, stays in Ready until Andy starts it by hand. Andy's own start is never held, and the limit never turns auto-build on.

**How to use:** Project settings → Automation → **Largest auto-build size** (Any size, Small only, Small and medium, Any sized ticket). MCP: `set_setting` `autoBuildMaxSize` (`project`, `value`: `"S"`, `"M"`, `"L"` or `null`); `get_project_settings` reads `autoBuildMaxSize`. Managed projects have it too: it is a control-plane setting per project.
