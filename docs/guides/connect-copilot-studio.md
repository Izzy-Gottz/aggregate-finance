---
description: Add Aggregate to a Microsoft Copilot Studio agent as an MCP server, with sign-in, so the agent can answer questions about your real finances. Read-only by default.
unlisted: true
---

# Connect Microsoft Copilot Studio to Aggregate

In Copilot Studio, an agent maker adds Aggregate once as a Model Context Protocol (MCP) tool. Each person who uses the
agent then signs in to Aggregate and chooses what the agent can see.

1. In Copilot Studio, open your agent and go to **Tools**. Choose **Add a tool**, then **New tool**, then **Model Context
   Protocol**.
2. Fill in the three fields:
   - **Server name:** `Aggregate`
   - **Server description:** `Reads the company's cash, runway, transactions, invoices, bills, payroll and reports from
     Aggregate, one reconciled set of numbers.` The agent uses this to decide when to call Aggregate.
   - **Server URL:** `https://app.aggregate.finance/mcp`
3. For authentication, choose **OAuth 2.0**, then **Dynamic discovery**, and choose **Create**. Copilot Studio finds
   Aggregate's sign-in and registers itself; there is no client ID or secret to paste.
4. Choose **Next**. On **Add tool**, choose **Create a new connection**. A sign-in window opens: sign in to Aggregate and
   choose which companies and data the agent can see.
5. Choose **Add to agent**.
6. Test it in the agent's test pane: "What's our runway?"

Each person who chats with the agent connects their own Aggregate account the first time the agent calls it, so one
agent can serve a team without sharing anyone's sign-in.

If your organization has data policies for Power Platform connectors, they apply to MCP tools too: an admin may need to
allow it first.

Self-hosting? Use `https://<your-server>/mcp` instead; it must be reachable over HTTPS.

**What it can do:** read your cash, runway, transactions, invoices, payroll, cap table and reports, and (only if you
allow it) add records, each one labeled and undoable for 30 days. It can never move money, pay bills or send anything.

Last checked 2026-11-13 against Microsoft's own help pages: [Connect your agent to an existing MCP server](https://learn.microsoft.com/microsoft-copilot-studio/mcp-add-existing-server-to-agent). All assistants: [Connect your AI](../connect-your-ai.md).
