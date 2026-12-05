# Changelog

This project follows [semantic versioning](https://semver.org).

## 0.1.0

First release.

- 21 tools over the VoiceMint public API: agents (list, get, create, update
  as a draft, publish), text chat with an agent, phone calls (place, get,
  list, debug), campaigns (create from JSON contacts, add contacts, start /
  pause / resume / cancel, status, per-contact results), phone numbers,
  knowledge bases (list, add text), workflows (run, get a run) and the
  credit balance.
- Confirmation for costly or irreversible tools: a preview plus a single-use
  `confirm_token` (HMAC, 5 minutes, bound to the arguments and the API key).
  `VOICEMINT_MCP_ALLOW_UNCONFIRMED=1` turns it off (unsafe).
- MCP tool annotations on every tool; contact phone numbers masked by
  default; transcripts and other third-party text marked as untrusted.
- Resources `voicemint://agents/{id}`, `voicemint://calls/{id}/transcript`,
  `voicemint://campaigns/{id}/report`; prompts `build_agent`,
  `test_agent_call`, `summarise_campaign`.
- stdio server (`voicemint-mcp` / `npx @voicemint/mcp`) and a stateless
  Streamable HTTP server (`dist/http.js`: `/mcp`, `/healthz`, `/readyz`,
  bearer API key) with a Dockerfile.
