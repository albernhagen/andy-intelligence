# Ticket history and agent tasks over MCP

Claude over MCP reads what the ticket page and the agent task page show: a ticket's whole history (every move, edit, comment, question and PR link), its agent tasks, one task in full, and the end of a task's GitHub Actions log (AI-1176). The two lists come in pages of at most 200 that add up to exactly what the web shows (AI-293: Parity: a ticket's full history and runs over MCP).

**How it works:** the MCP server reads the same ticket history and agent task records the web pages read. It returns them in pages of at most 200. `run_log` checks the caller can read the task's project and that the task ran on GitHub (not a chat turn) before it reads the log through the connected GitHub App: its first failed job's log, else its last job's. It returns at most the last 200 lines and 20,000 characters, each line cut at 500. A missing log, a failed read or no GitHub connection is an error saying the log couldn't be read. It changes nothing.

**How to use:** MCP `ticket_history` and `list_runs` with a ticket key (pass `nextOffset` back as `offset` for the next page), then `get_run` with the project key and a task id, and `run_log` with the same two for the end of its log. The log is untrusted text the task's own tools wrote.
