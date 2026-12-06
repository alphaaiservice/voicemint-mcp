/**
 * The server over MCP Streamable HTTP, for hosted use (`node dist/http.js`,
 * the Docker image). Stateless: every POST /mcp gets a fresh server bound to
 * the caller's own API key, so any replica can answer any request.
 *
 *   POST /mcp       MCP JSON-RPC (Authorization: Bearer vm_sk_… required)
 *   GET  /healthz   liveness
 *   GET  /readyz    readiness (the catalogue loaded)
 *
 * Tool groups: the X-VoiceMint-Toolsets header (`agents,music`, `all`, `auto`)
 * per request, else VOICEMINT_MCP_TOOLSETS, else auto (the key's permissions,
 * detected once per key and cached for 5 minutes). `file_path` arguments are
 * refused here (only public `file_url`s).
 *
 * Environment: PORT (8080), HOST (127.0.0.1; the image sets 0.0.0.0),
 * VOICEMINT_BASE_URL (the API, default production), VOICEMINT_MCP_CONFIRM_SECRET
 * (HMAC secret for confirm tokens; set the same value on every replica),
 * VOICEMINT_MCP_ALLOWED_ORIGINS (comma list; when set, browser requests from
 * other origins are refused), VOICEMINT_MCP_ALLOW_UNCONFIRMED (unsafe).
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { VoiceMintClient, type FetchLike } from './client.js';
import { ConfirmStore, Toolkit, loadSpec } from './core.js';
import type { Lookup } from './files.js';
import { buildServer } from './server.js';
import {
  DetectionCache,
  TOOLSETS_ENV,
  TOOLSETS_HEADER,
  ToolsetError,
  detectToolsets,
  parseToolsets,
  type ToolsetChoice,
} from './toolsets.js';
import { VERSION } from './version.js';

export const MAX_BODY_BYTES = 1024 * 1024;
const KEY_PATTERN = /^vm_sk_[A-Za-z0-9_-]{8,}$/;

export interface HttpOptions {
  /** The VoiceMint API (default: VOICEMINT_BASE_URL, then production). */
  baseUrl?: string | undefined;
  /** fetch used to call the API (tests). */
  fetch?: FetchLike;
  /** HMAC secret for confirm tokens (default: VOICEMINT_MCP_CONFIRM_SECRET, else random per process). */
  confirmSecret?: string | undefined;
  /** Browser origins allowed to call /mcp (default: VOICEMINT_MCP_ALLOWED_ORIGINS; empty = any). */
  allowedOrigins?: string[];
  allowUnconfirmed?: boolean;
  /** Default tool groups when a request sends no X-VoiceMint-Toolsets header (default: VOICEMINT_MCP_TOOLSETS, else auto). */
  toolsets?: string;
  /** fetch for third-party URLs (file_url downloads, link checks; tests). */
  fetchExternal?: FetchLike;
  /** DNS lookup for the private-address check (tests). */
  lookup?: Lookup;
  /** One line per request (default: JSON to stderr). Never given keys or bodies. */
  log?: (entry: Record<string, unknown>) => void;
}

function envList(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) {
  sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);
}

class TooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

/** The bearer key from the Authorization header, if it looks like a secret key. */
export function bearerKey(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? '';
  const [scheme, token] = header.split(/\s+/, 2);
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return KEY_PATTERN.test(token) ? token : null;
}

export function createHttpServer(options: HttpOptions = {}): HttpServer {
  const spec = loadSpec();
  const confirm = new ConfirmStore(
    options.confirmSecret ?? process.env.VOICEMINT_MCP_CONFIRM_SECRET ?? undefined,
    spec.confirm_ttl_seconds ?? 300,
  );
  const allowedOrigins = options.allowedOrigins ?? envList('VOICEMINT_MCP_ALLOWED_ORIGINS');
  const log = options.log ?? ((entry) => process.stderr.write(`${JSON.stringify(entry)}\n`));
  // Fails at start-up (not per request) when the server's own default is wrong.
  const defaultToolsets: ToolsetChoice = parseToolsets(options.toolsets ?? process.env[TOOLSETS_ENV]);
  const detections = new DetectionCache();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { status: 'ok', version: VERSION });
    if (req.method === 'GET' && path === '/readyz') {
      return sendJson(res, 200, { status: 'ready', tools: spec.tools.length });
    }
    if (path !== '/mcp') return sendJson(res, 404, { error: 'not found' });

    const origin = req.headers.origin;
    if (origin && allowedOrigins.length && !allowedOrigins.includes(origin)) {
      return rpcError(res, 403, -32003, 'Origin not allowed');
    }
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
      return rpcError(res, 405, -32000, 'Method not allowed: this server is stateless; POST JSON-RPC to /mcp.', {
        allow: 'POST',
      });
    }
    const apiKey = bearerKey(req);
    if (!apiKey) {
      return rpcError(res, 401, -32001, 'Send your VoiceMint secret key as "Authorization: Bearer vm_sk_…".', {
        'www-authenticate': 'Bearer realm="voicemint"',
      });
    }

    let toolsets = defaultToolsets;
    const header = req.headers[TOOLSETS_HEADER];
    if (header !== undefined) {
      try {
        toolsets = parseToolsets(Array.isArray(header) ? header.join(',') : header);
      } catch (err) {
        return rpcError(res, 400, -32602, err instanceof ToolsetError ? err.message : 'Bad X-VoiceMint-Toolsets header');
      }
    }

    let body: unknown;
    try {
      body = await readBody(req);
    } catch (err) {
      if (err instanceof TooLarge) return rpcError(res, 413, -32600, 'Request body too large');
      return rpcError(res, 400, -32700, 'Parse error: the body must be JSON');
    }

    const client = new VoiceMintClient({
      apiKey,
      baseUrl: options.baseUrl,
      userAgent: `voicemint-mcp/${VERSION} http`,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const subject = createHash('sha256').update(apiKey).digest('hex');
    const toolkit = new Toolkit(client, {
      spec,
      confirm,
      subject,
      toolsets,
      detect: () => detections.get(subject, () => detectToolsets(client)),
      allowLocalFiles: false,
      ...(options.fetchExternal ? { fetchExternal: options.fetchExternal } : {}),
      ...(options.lookup ? { lookup: options.lookup } : {}),
      ...(options.allowUnconfirmed !== undefined ? { allowUnconfirmed: options.allowUnconfirmed } : {}),
    });
    await toolkit.ready();
    const server = buildServer(toolkit);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  return createServer((req, res) => {
    const started = Date.now();
    res.on('finish', () => {
      log({ method: req.method, path: (req.url ?? '/').split('?')[0], status: res.statusCode, ms: Date.now() - started });
    });
    handle(req, res).catch((err) => {
      log({ level: 'error', message: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error');
      else res.end();
    });
  });
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? '127.0.0.1';
  const server = createHttpServer();
  if (!process.env.VOICEMINT_MCP_CONFIRM_SECRET) {
    process.stderr.write(
      'voicemint-mcp: VOICEMINT_MCP_CONFIRM_SECRET is not set: confirm tokens only work on this process ' +
        '(set the same secret on every replica).\n',
    );
  }
  server.listen(port, host, () => process.stderr.write(`voicemint-mcp ${VERSION} listening on http://${host}:${port}/mcp\n`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
