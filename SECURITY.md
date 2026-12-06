# Security

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub's
**Security → Report a vulnerability** on this repository, with steps to
reproduce. We aim to acknowledge within 3 working days.

If you cannot use GitHub's form, email **developers@alphaaiservice.com** with the subject
"Security: voicemint-mcp". Do not include live secret keys in the report.

## How the server protects you

- **No data or credentials of its own.** Every tool is a call to the
  VoiceMint public API with the caller's API key. Permissions, billing,
  compliance checks and rate limits are enforced by the API, never here.
- **Keys.** Use a dedicated secret key with only the permissions the
  assistant needs (`agents`, `media`, `meet`; read-only if it only needs to
  read). The server's tool groups follow the key's permissions by default and a test key
  (`vm_sk_test_…`) while experimenting. Keys can never reach admin, account,
  key-management or billing endpoints. Revoke a key in VoiceMint →
  Settings → Developers and it stops working at once. Never commit a key to
  a client config that is checked in.
- **Confirmation.** Placing a call, starting or cancelling a campaign,
  publishing an agent, running a workflow, deleting a cloned voice and
  every paid generation (speech, cloning, voice effects, isolation, audio
  translation, dubbing, music, songs, video, images) first return a preview and a
  `confirm_token` (HMAC-SHA256 over the tool, the exact arguments and the
  caller's key; 5-minute expiry; single use). The assistant must show the
  preview and ask you. `VOICEMINT_MCP_ALLOW_UNCONFIRMED=1` disables this and
  should only be used for unattended automation you trust.
- **Prompt injection.** Transcripts, translations, contacts, knowledge text,
  meet content, agent replies, workflow output and job records are returned with an `untrusted_content_warning`.
  Costly actions still need your confirmation, which shows the real
  recipient and cost.
- **Privacy.** Contact phone numbers are masked unless the assistant asks
  for them in full (`show_full_numbers`). The HTTP server logs method, path,
  status and duration only: never keys, tool arguments or results.
- **URL fetching is narrow.** The server fetches a URL itself only for an
  input file the assistant passed as `file_url` (and for `get_download_link`
  with `check: true`, a HEAD request). Only public `https://` addresses are
  allowed (loopback, private, link-local and similar ranges are refused
  after DNS resolution), redirects are not followed, downloads are
  size-limited, and no API key or other header of yours is sent. Result
  files are never downloaded: the assistant gets links. Links on the API's
  own host need your key and are only described, never fetched.
- **Local files.** `file_path` works only on the local stdio server and only
  for audio, video and image files; `VOICEMINT_MCP_LOCAL_FILES=0` turns it
  off. The hosted server refuses it.

## Hosted deployment notes

- Run behind TLS. `POST /mcp` requires `Authorization: Bearer vm_sk_…`;
  other bearer tokens are refused before any API call.
- Set `VOICEMINT_MCP_CONFIRM_SECRET` (32+ random bytes) from a secret store,
  the same on every replica.
- Set `VOICEMINT_MCP_ALLOWED_ORIGINS` when browsers can reach the server.
- The image runs as the unprivileged `node` user and contains no key.
