# Changelog

This project follows [semantic versioning](https://semver.org).

## 0.2.2 — 2026-12-22

- README: the example now walks through a clinic appointment-reminder agent.
  No code changes.

## 0.2.1 — 2026-12-06

- Published from GitHub Actions through npm trusted publishing (OIDC), with
  provenance; no stored npm token. No code changes.

## 0.2.0

Tool groups: one server for every VoiceMint app.

- Tool groups `agents`, `voice`, `music`, `video`, `image`, `meet` and the
  always-on `jobs`. Choose with `--toolsets agents,music`,
  `VOICEMINT_MCP_TOOLSETS` or, on the HTTP server, the
  `X-VoiceMint-Toolsets` header. The default, `auto`, probes the key's
  permissions (one cheap read per permission: agents, meet, media) and
  enables only the groups the key may use; it falls back to `agents` +
  `jobs` when nothing can be learnt. Resources and prompts follow the groups.
- `voice`: `text_to_speech`, `transcribe_audio`, `list_voices`,
  `clone_voice`, `delete_voice`, `list_voice_effects`, `change_voice`,
  `isolate_voice`, `translate_text`, `translate_audio`, `dub_video`,
  `list_dubbing_projects`.
- `music`: `generate_music` (async job), `create_song`, `list_songs`, `get_song`.
- `video`: `generate_video`, `list_video_models`, plus dubbing.
- `image`: `generate_image`, `edit_image` (on a generation or an uploaded
  file), `list_image_models`.
- `meet`: `list_personas`, `list_meet_categories`, `list_experts`,
  `create_expert`, `list_meets`, `get_meet`, `create_meet`,
  `add_meet_source`, `end_meet`.
- `jobs`: `get_job` (one status shape for generation, music, song,
  translation, isolation and dubbing jobs), `wait_for_job` (backoff from
  2 s, x1.5, at most 15 s apart; timeout default 55 s, max 300 s),
  `get_download_link`; `credit_balance` moved here.
- Every paid generation, cloning, dubbing and voice deletion is a confirm
  tool: the preview shows what will be made, the input file and the credit
  balance ("credits are charged per generation": the API gives no estimate).
- Results are links, never file bytes: audio answers keep only the stored
  copy's link, inline `data:` URIs are replaced, storage links are checked
  without the API key, API links are marked as needing the user's key.
- Input files as `file_url` (public https, downloaded without the API key,
  no redirects or private addresses, size-limited) or `file_path` (stdio
  only, media files only; `VOICEMINT_MCP_LOCAL_FILES=0` turns it off).
- New prompts: `voice_over`, `translate_recording`, `make_jingle`,
  `background_music`, `dub_video`, `product_image`, `practice_interview`;
  new resources `voicemint://songs/{song_id}`, `voicemint://meets/{meet_id}`.
- Catalogue `spec_version` 2 (tool `groups`, `toolsets`).
- The default API base URL is now `https://api.voicemint.io/api/v1`, the
  VoiceMint developer API address. The previous default,
  `https://voicemint-api.alphaaiservice.com/api/v1`, still works: it serves
  the same API, so a `VOICEMINT_BASE_URL` pinned to it keeps working.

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
