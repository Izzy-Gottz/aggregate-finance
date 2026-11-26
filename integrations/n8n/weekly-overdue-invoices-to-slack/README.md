# Weekly overdue invoices by age, with reminder drafts, to Slack (n8n template)

Every Monday at 9:00, n8n reads your invoices through Aggregate's remote MCP server and posts an accounts-receivable
aging report to Slack:
- the amount overdue in each bucket (1-30, 31-60, 61-90 and 90+ days), per currency and per company;
- a per-customer table, worst first.

A second message holds **reminder drafts** for the customers furthest behind, with their invoice numbers and a tone
that matches how late they are. A quiet week sends nothing.

Aggregate is the open-source (AGPL-3.0), read-only finance MCP server. It reconciles your banks, cards, payment apps,
books and payroll into one ledger. Nothing in this workflow can change a record, contact a customer or move money. The
drafts go to your Slack channel only, for a person to review and send.

v2 (2026-11-12) replaces v1, which n8n's reviewers declined as too basic. v1 was one invoice list with an AI pick.

## Nodes

```
Every Monday 9:00 → Settings → Aging by customer → Aging by company → Overdue invoices → Build aging report
  → Anything overdue? → Build summary → Post summary → Draft reminders → Any drafts? → Post drafts
```

- `Aging by customer` and `Aging by company` are MCP Client calls to `query_invoices`, grouped by customer or company
  and aging. These two cover every unpaid invoice.
- `Overdue invoices` is an MCP Client call to `search_invoices` (up to 200 invoices, for the numbers in the drafts).
- `Build aging report` adds the reads up in code.
  - It checks that the customer and company views agree, and the summary warns if they don't.
  - No AI and no model key: every amount is Aggregate's.
- `Draft reminders` writes one draft per customer whose oldest invoice is at least in `draftFromBucket`.
  - Tone: 1-30 friendly, 31-60 firm, 61-90 second notice, 90+ final notice.

## Setup

1. Import `workflow.json` into n8n (tested on n8n 2.42.7).
2. **Aging by customer**: endpoint `https://app.aggregate.finance/mcp` (self-hosted: `https://<your-server>/mcp`),
   transport *HTTP Streamable*, authentication *MCP OAuth2*.
   - In the credential, turn on **Use Dynamic Client Registration**, set the server URL to
     `https://app.aggregate.finance` and click **Connect**.
   - Sign in, then pick the companies and data this connection may read. It needs invoices.
   - Use the same credential in **Aging by company** and **Overdue invoices**.
3. **Post summary** and **Post drafts**: connect Slack and choose the channel (default `#finance`).
4. **Settings**:
   - `minCustomerAmount` (default 100): the smallest overdue balance to list;
   - `maxCustomers` (15): rows in the table;
   - `draftFromBucket` (`31-60`): one of `1-30`, `31-60`, `61-90`, `90+`;
   - `maxDrafts` (5);
   - `signOff`.
5. Run it once with **Execute workflow**, then activate it.

## Example messages

These are from a test run with made-up invoices. The companies and customers are invented.

> *Overdue invoices by age*
> *Total $37,910.00*: 1-30 days $5,110.00 · 31-60 days $9,800.00 · 61-90 days $10,500.00 · 90+ days $12,500.00
>
> *By company*
> • Bluebird Studio: $30,510.00 (90+ days: $12,500.00)
> • Harbor Labs: $7,400.00 (90+ days: $0.00)
>
> *By customer* (worst first, $100.00 and up)
> ```
> Customer             Overdue       1-30      31-60      61-90         90+
> Oakline Retail    $16,700.00  $4,200.00          -          -  $12,500.00
> Ferris & Co       $12,900.00          -  $9,800.00  $3,100.00           -
> Pinecrest Clinic   $7,400.00          -          -  $7,400.00           -
> Atlas Freight        $850.00    $850.00          -          -           -
> ```
> Customer and company totals agree.

> *Reminder drafts for review* (3). Nothing has been sent: copy, edit and send the ones you want yourself.
>
> *Oakline Retail* · Final notice · oldest bucket 90+ days
> > Hi Oakline Retail team,
> > Our records show 3 invoices past due, $16,700.00 in total:
> > • INV-1003: $12,500.00, due 2026-09-01 (130 days late)
> > …
> > These are more than 90 days past due. Please arrange payment or contact us within 7 days so we can agree on next steps.
> > Thank you, the accounts team

To try it without an account, point the three Aggregate nodes at `https://app.aggregate.finance/demo/mcp` with
authentication *None*, and swap the Slack nodes for No Op nodes. The demo's invoices may all be current on a given
day, and then the run correctly stops at **Anything overdue?**.
