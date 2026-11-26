# Aggregate connector for Microsoft Copilot Studio and Power Platform (DRAFT, not submitted)

Status, 2026-11-13: **draft. Do not submit.** Certification locks the tool definitions (new tools or significant changes
need a resubmission), and Aggregate's tools list is frozen until the OpenAI and Muse reviews close and the after-reviews
queue lands. Submit only after that, with Lead's GO and Yisrael's Partner Center submit.

Until then, people use Aggregate in Copilot Studio without a certified connector: the MCP onboarding wizard with
Dynamic discovery (docs/guides/connect-copilot-studio.md, unlisted until Ship has tested it).

## Files

| File | What it is |
| --- | --- |
| `apiDefinition.swagger.json` | OpenAPI 2.0: one `POST /mcp` with `x-ms-agentic-protocol: mcp-streamable-1.0`, operationId `InvokeMCP`; OAuth 2.0 (authorization code) on app.aggregate.finance; Website, Privacy policy and Categories metadata |
| `apiProperties.json` | The generic OAuth 2 connection (`identityProvider: oauth2`, `redirectMode: GlobalPerConnector`), brand color `#141312`, publisher Aggregate Finance LLC. `clientId` is a placeholder |
| `intro.md` | The public documentation Microsoft generates the connector page from |
| `icon.png` | 230×230, solid brand ink `#141312`, gold mark at about 45% of the canvas (Microsoft: 100–230 px, non-transparent, not white, mark under 70%) |

No secrets are in these files.

## Before submitting

1. **A static OAuth client for Microsoft** on live (like Muse's: a DB row, client_secret_basic or _post), with the
   redirect URI Power Platform shows for the connector (Global Per Connector:
   `https://global.consent.azure-apim.net/redirect/<api-name>`; the api-name comes from the submission). Its client ID
   replaces `SET_AT_SUBMISSION`; Yisrael pastes the secret in Partner Center. Renew the secret a month before it expires.
2. In a Power Platform developer environment: import these files as a custom connector inside a solution, run Solution
   checker, make at least 10 successful calls of `InvokeMCP` (tools/list and tool calls), export the connector solution;
   build a test flow in a second solution and export it; package both with Package Deployer; zip with `intro.md`; run
   `ConnectorPackageValidator.ps1`.
3. Upload the zip to Azure Blob Storage and make a SAS URI valid for at least 15 days.
4. A test account for Microsoft's reviewers (non-expiring, demo data).
5. Partner Center (his): Microsoft 365 and Copilot → New offer → Connectors & Agents in Microsoft Copilot Studio.

Sources: https://learn.microsoft.com/microsoft-copilot-studio/mcp-server-certification ·
https://learn.microsoft.com/connectors/custom-connectors/certification-submission. Steps in
~/aggregate-drafts/partners/microsoft-acumatica-steps.md (§3).
