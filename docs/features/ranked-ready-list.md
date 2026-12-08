# Ranked Ready list

A project's Ready tickets in board order (the order is the priority), each with its score label ("S · low risk · confident") and the refine agent's reasons for size, risk and confidence. Filter by size, risk or confidence; a ticket without that score isn't listed. MCP `list_ready` and REST return it, with the reasons (AI-298). In the web, the board's Ready lane filters risk and confidence by the same rule (AI-343) and the board's Size filter covers every lane (AI-640); its cards show size, risk and confidence, and the ticket panel the score with its reasons.

**How to use:** On a project's board, Filter in the Ready lane (`/p/<project>?size=S&risk=low`; the old `/ready` URL opens it); MCP `list_ready`; REST `GET /api/projects/<id>/ready`.
