# Security

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub's
**Security → Report a vulnerability** on this repository, with steps to
reproduce. We aim to acknowledge within 3 working days.

## How the server protects you

- **No data or credentials of its own.** Every tool is a call to the
  VoiceMint public API with the caller's API key. Permissions, billing,
  compliance checks and rate limits are enforced by the API, never here.
- **Keys.** Use a dedicated secret key with only the `agents` permission
  (read-only if the assistant only needs to read) and a test key
  (`vm_sk_test_…`) while experimenting. Keys can never reach admin, account,
  key-management or billing endpoints. Revoke a key in VoiceMint →
  Settings → Developers and it stops working at once. Never commit a key to
  a client config that is checked in.
- **Confirmation.** Placing a call, starting or cancelling a campaign,
  publishing an agent and running a workflow first return a preview and a
  `confirm_token` (HMAC-SHA256 over the tool, the exact arguments and the
  caller's key; 5-minute expiry; single use). The assistant must show the
  preview and ask you. `VOICEMINT_MCP_ALLOW_UNCONFIRMED=1` disables this and
  should only be used for unattended automation you trust.
- **Prompt injection.** Transcripts, contacts, knowledge text, agent replies
  and workflow output are returned with an `untrusted_content_warning`.
  Costly actions still need your confirmation, which shows the real
  recipient and cost.
- **Privacy.** Contact phone numbers are masked unless the assistant asks
  for them in full (`show_full_numbers`). The HTTP server logs method, path,
  status and duration only: never keys, tool arguments or results.
- **No URL fetching.** The server never fetches URLs itself.

## Hosted deployment notes

- Run behind TLS. `POST /mcp` requires `Authorization: Bearer vm_sk_…`;
  other bearer tokens are refused before any API call.
- Set `VOICEMINT_MCP_CONFIRM_SECRET` (32+ random bytes) from a secret store,
  the same on every replica.
- Set `VOICEMINT_MCP_ALLOWED_ORIGINS` when browsers can reach the server.
- The image runs as the unprivileged `node` user and contains no key.
