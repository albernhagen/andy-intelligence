# Largest auto-build size

A project can limit auto-build to small tickets (AI-725, ADR-0249). Since AI-1015 (ADR-0428) this is the project's **Tolerance**, and since AI-1369 (ADR-0669) its only part: the risk and confidence parts were removed. Since AI-1364 (ADR-0663) the Tolerance does not limit what Autopilot answers on its own ([Autopilot](autopilot.md)). Only Andy changes it: the weekly check that lowered it on its own was removed (AI-1543, ADR-0778). Default: size M for new projects; existing projects keep their setting (any size if never set).

| Where                         | What it shows                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Ticket status line (web, MCP) | While auto-build is on: "Ready · auto-build skips it: size M is above what auto-build takes (size S only); start it by hand" |
| Project dispatch decision     | `size_held` when that is the only reason no Ready ticket started                                                             |
| In flight queue               | The same reason on a skipped ticket                                                                                          |
| Settings change log           | Every change, with Revert                                                                                                    |

**How it works:** the dispatcher starts a Ready ticket on its own only when its size is at or below the project's **Largest auto-build size**. A larger ticket, or one with no size while a limit is set, stays in Ready until Andy starts it by hand. Andy's own start is never held, and the limit never turns auto-build on.

**How to use:** Project settings → Automation → **Tolerance** → size (Any size, Small only, Small and medium, Any sized ticket); the line beside **Tolerance** reads "Size up to M" or "Any size". MCP: `set_setting` `autoBuildMaxSize` (`project`, `value`: `"S"`, `"M"`, `"L"` or `null`); `get_project_settings` reads `autoBuildMaxSize` and `tolerance` (the same line). Managed projects have it too: it is a control-plane setting per project.
