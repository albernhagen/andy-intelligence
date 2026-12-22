# Ranked Ready list

A project's Ready tickets in board order (the order is the priority), each with its score label ("S · low attention": size and Attention, AI-1047) and the refine agent's reasons for size, risk and confidence. Filter by size, risk or confidence; a ticket without that score isn't listed. MCP `list_ready` and REST return it, with the reasons (AI-298), and each ticket's `attention` with its parts and their reasons (AI-1049, [board over MCP](board-over-mcp.md)). In the web, the board's Ready lane filters risk and confidence by the same rule (AI-343) and the board's Size filter covers every lane (AI-640); its cards show size and Attention, and the ticket panel the score with the reasons for risk, confidence, product impact and architecture impact.

**How it works:** the API reads a project's Ready tickets in board order with each one's refine scores and reasons, and filters them by size, risk or confidence. The web board, MCP `list_ready` and REST use the same rule.

**How to use:** On a project's board, Filter in the Ready lane (`/p/<project>?size=S&risk=low`; the old `/ready` URL opens it); MCP `list_ready`; REST `GET /api/projects/<id>/ready`.
