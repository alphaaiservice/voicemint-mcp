#!/usr/bin/env node
/**
 * `voicemint-mcp` / `npx @voicemint/mcp`: the server on stdio, for local
 * clients (Claude Desktop, Claude Code, Cursor). Needs VOICEMINT_API_KEY;
 * VOICEMINT_BASE_URL is optional. stdout is the protocol: logs go to stderr.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { VoiceMintClient, VoiceMintError } from './client.js';
import { Toolkit } from './core.js';
import { buildServer } from './server.js';
import { VERSION } from './version.js';

async function main(): Promise<number> {
  const arg = process.argv[2];
  if (arg === '--version' || arg === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(
      'voicemint-mcp: the VoiceMint MCP server on stdio.\n' +
        'Environment: VOICEMINT_API_KEY (required), VOICEMINT_BASE_URL (optional),\n' +
        'VOICEMINT_MCP_ALLOW_UNCONFIRMED=1 (UNSAFE: skip confirmation previews).\n',
    );
    return 0;
  }
  let client: VoiceMintClient;
  try {
    client = new VoiceMintClient({ userAgent: `voicemint-mcp/${VERSION} stdio` });
  } catch (err) {
    process.stderr.write(`voicemint-mcp: ${err instanceof VoiceMintError ? err.message : String(err)}\n`);
    return 2;
  }
  const toolkit = new Toolkit(client);
  if (toolkit.allowUnconfirmed) {
    process.stderr.write(
      'voicemint-mcp: VOICEMINT_MCP_ALLOW_UNCONFIRMED is set: calls, campaign starts, publishes and workflow ' +
        'runs happen WITHOUT a confirmation step.\n',
    );
  }
  await buildServer(toolkit).connect(new StdioServerTransport());
  return 0;
}

main().then(
  (code) => {
    // The server keeps running until stdin closes; exitCode does not stop it.
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`voicemint-mcp: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
