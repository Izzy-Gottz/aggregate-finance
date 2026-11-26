# Aggregate

Aggregate is a read-only finance hub. It brings a company's banks, cards, payment processors, books and payroll together
as one reconciled set of numbers, and serves them to any AI assistant or agent over the Model Context Protocol (MCP).
This connector lets an agent answer questions such as "What's our runway?" or "Which invoices are overdue?" from those
numbers.

## Publisher: Aggregate Finance LLC

## Prerequisites

- An Aggregate account (sign up at https://app.aggregate.finance; free during beta) with at least one connected source.
- Each person who uses the agent signs in with their own Aggregate account and chooses what the connection can see.

## Supported operations

The connector exposes one MCP endpoint (`InvokeMCP`). The agent discovers Aggregate's tools from it. They read:

- cash, burn and runway per company, with fixed definitions;
- transactions, searchable and filterable;
- invoices and bills, with aging and what's overdue;
- payroll, the cap table and standard reports;
- upcoming payments and items waiting for a person's review.

Some tools can add records (for example an entry or a payment record), but only when the person allowed that when
signing in. Every such record is labeled and can be undone for 30 days. No tool can move money, pay a bill or send
anything.

## Obtaining credentials

Choose **Sign in with Aggregate** when creating the connection, sign in to Aggregate, and choose which companies and data
the agent can see. Access can be removed at any time in Aggregate under Connect your AI.

## Getting started

1. Add the Aggregate connector as a tool to your agent.
2. Create a connection and sign in to Aggregate.
3. Ask the agent: "What's our cash and runway?"

Full guide: https://docs.aggregate.finance

## Known issues and limitations

- Numbers are as current as each source's last sync; every answer says how current each source is.
- Read access only by default; adding records needs the person's permission at sign-in.
- Connected sources and their availability are listed at https://docs.aggregate.finance/connectors.

## Frequently asked questions

**Does Aggregate move money?** No. It reads, and with permission it can add records in Aggregate itself; it can never
move money, pay bills or send anything.

**Where is the data stored?** In Aggregate's hosted service, separated per workspace. See https://aggregate.finance/privacy.

## Deployment instructions

Use the certified connector from the connector list, or import `apiDefinition.swagger.json` and `apiProperties.json`
as a custom connector with your own OAuth client.
