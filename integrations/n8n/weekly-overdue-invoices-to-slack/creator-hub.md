# n8n Creator Hub submission

Paste-ready copy for creators.n8n.io. Upload `workflow.json` from this folder (v2, 16 nodes). It holds no credentials
or instance ID. This resubmits template 22289, which was declined as "too basic" on v1.

**Title:** Send a weekly accounts receivable aging report and reminder drafts to Slack from Aggregate

**Description** (Markdown):

```markdown
## Who's it for
Founders, finance leads and bookkeepers who want a Monday view of who owes them money and how late it is, without opening the books, plus ready-to-edit reminders for the customers furthest behind. Works for one company or many.

## How it works
1. Every Monday at 9:00, three direct calls to Aggregate's MCP server read aging by customer and by company (`query_invoices`) and the overdue invoices themselves (`search_invoices`).
2. A Code node builds the aging buckets (1-30, 31-60, 61-90, 90+ days) per currency, per company and per customer, worst first, and checks that the customer and company views agree.
3. An IF node stops on a clean week, so there's no message.
4. Slack gets the aging report, with a per-customer table.
5. A second Code node drafts one reminder per customer past your chosen bucket, listing their invoice numbers, with a tone that matches how late they are. The drafts are posted to Slack for you to review.

No AI model is used, so every number is exactly Aggregate's. Aggregate is read-only here and can't move money. Nothing is sent to your customers.

## How to set up
1. **Aging by customer**: create an MCP OAuth2 credential with Dynamic Client Registration on and Server URL `https://app.aggregate.finance`, then Connect and allow invoices. Use the same credential in **Aging by company** and **Overdue invoices**.
2. **Post summary** and **Post drafts**: connect Slack and pick the channel.
3. **Settings**: the smallest balance to list, table rows, which bucket starts the drafts, how many drafts and your sign-off.
4. Run it once, then activate.

## Requirements
An Aggregate account (hosted, free during beta, or your own server's `/mcp`) and Slack.

## How to customize
Change the schedule or channel, edit the reminder wording in **Draft reminders**, or swap Slack for an email node that sends the report to yourself. To try it without an account, point the Aggregate nodes at `https://app.aggregate.finance/demo/mcp` with authentication None.
```

Notes for the person submitting:
- New creators get one template in review at a time. Upload the JSON first ("Upload new version"), and edit the
  description only if the upload asks for it.
- Tested headless on n8n 2.42.7 on 2026-11-12:
  - With made-up overdue invoices in Aggregate's real response shape, every node ran.
  - Against the live public demo, the three calls worked; nothing was overdue that day, so the run stopped at
    "Anything overdue?".
  - Slack was replaced with No Op, so the post steps are untested.
