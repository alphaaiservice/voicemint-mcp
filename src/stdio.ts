#!/usr/bin/env node
/**
 * `voicemint-mcp` / `npx @voicemint/mcp`: the server on stdio, for local
 * clients (Claude Desktop, Claude Code, Cursor). Needs VOICEMINT_API_KEY;
 * VOICEMINT_BASE_URL is optional. Tool groups: `--toolsets agents,music` or
 * VOICEMINT_MCP_TOOLSETS (default auto). stdout is the protocol: logs go to stderr.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { VoiceMintClient, VoiceMintError } from './client.js';
import { Toolkit } from './core.js';
import { LOCAL_FILES_ENV } from './files.js';
import { buildServer } from './server.js';
import { GROUPS, TOOLSETS_ENV, parseToolsets, toolsetsFromArgv } from './toolsets.js';
import { VERSION } from './version.js';

const HELP =
  'voicemint-mcp: the VoiceMint MCP server on stdio.\n\n' +
  'Options:\n' +
  `  --toolsets <list>  tool groups to serve: ${GROUPS.join(', ')}, all or auto (default auto:\n` +
  '                     the groups your API key has permission for). jobs is always on.\n' +
  '  --version, --help\n\n' +
  'Environment: VOICEMINT_API_KEY (required), VOICEMINT_BASE_URL (optional),\n' +
  `${TOOLSETS_ENV} (same as --toolsets; the flag wins),\n` +
  `${LOCAL_FILES_ENV}=0 (refuse file_path arguments; only file_url),\n` +
  'VOICEMINT_MCP_ALLOW_UNCONFIRMED=1 (UNSAFE: skip confirmation previews).\n';

function localFilesAllowed(): boolean {
  const v = (process.env[LOCAL_FILES_ENV] ?? '').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(v);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  let toolkit: Toolkit;
  try {
    const choice = parseToolsets(toolsetsFromArgv(argv) ?? process.env[TOOLSETS_ENV]);
    const client = new VoiceMintClient({ userAgent: `voicemint-mcp/${VERSION} stdio` });
    toolkit = new Toolkit(client, { toolsets: choice, allowLocalFiles: localFilesAllowed() });
  } catch (err) {
    process.stderr.write(`voicemint-mcp: ${err instanceof VoiceMintError ? err.message : String(err)}\n`);
    return 2;
  }
  await toolkit.ready();
  const detection = toolkit.selection.detection;
  process.stderr.write(
    `voicemint-mcp ${VERSION}: tool groups ${toolkit.groups.join(', ')}` +
      (detection ? (detection.fallback ? ' (auto-detection failed: default)' : ' (auto-detected from the key)') : '') +
      '\n',
  );
  if (toolkit.allowUnconfirmed) {
    process.stderr.write(
      'voicemint-mcp: VOICEMINT_MCP_ALLOW_UNCONFIRMED is set: calls, campaign starts, publishes, workflow runs ' +
        'and paid generations happen WITHOUT a confirmation step.\n',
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
