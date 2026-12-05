// The Streamable HTTP entry: health endpoints, auth, a real MCP client over
// HTTP calling a tool with the caller's key, and confirm tokens shared across
// stateless requests but bound to the key that asked for the preview.
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';

import { createHttpServer } from '../src/http.js';
import { routedApi, type Api } from './helpers.js';

const KEY_A = 'vm_sk_test_aaaaaaaaaa';
const KEY_B = 'vm_sk_test_bbbbbbbbbb';

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function start(api: Api, options: Record<string, unknown> = {}): Promise<string> {
  server = createHttpServer({ baseUrl: 'https://api.example.test/api/v1', fetch: api.fetch, confirmSecret: 'test', log: () => {}, ...options });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function connect(base: string, key: string): Promise<Client> {
  const client = new Client({ name: 'vitest-http', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  await client.connect(transport);
  return client;
}

const PLACE = { agent_id: 'a1', to: '+919876543210' };
const callRoutes = () =>
  routedApi({
    'GET /agents': { items: [{ id: 'a1', name: 'EMI bot' }], total: 1 },
    'GET /agents/a1': { id: 'a1', name: 'EMI bot' },
    'GET /agents/numbers': { items: [] },
    'GET /credits/balance': { total_available: 10 },
    'POST /agents/calls': [201, { call_id: 'c9' }],
  });

describe('HTTP entry', () => {
  it('answers /healthz and /readyz without a key', async () => {
    const base = await start(routedApi());
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });
    const ready = await fetch(`${base}/readyz`);
    expect(await ready.json()).toMatchObject({ status: 'ready', tools: 21 });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it('refuses /mcp without a secret key, GET/DELETE, bad JSON and foreign origins', async () => {
    const base = await start(routedApi(), { allowedOrigins: ['https://allowed.example'] });
    const init = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    let r = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify(init), headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('Bearer');
    r = await fetch(`${base}/mcp`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer some-jwt-token' } });
    expect(r.status).toBe(401);
    r = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${KEY_A}` } });
    expect(r.status).toBe(405);
    r = await fetch(`${base}/mcp`, { method: 'POST', body: '{nope', headers: { authorization: `Bearer ${KEY_A}` } });
    expect(r.status).toBe(400);
    r = await fetch(`${base}/mcp`, {
      method: 'POST',
      body: JSON.stringify(init),
      headers: { authorization: `Bearer ${KEY_A}`, origin: 'https://evil.example' },
    });
    expect(r.status).toBe(403);
  });

  it('serves MCP over HTTP with the caller key', async () => {
    const api = callRoutes();
    const base = await start(api);
    const client = await connect(base, KEY_A);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(21);
      const result = await client.callTool({ name: 'list_agents', arguments: {} });
      expect(JSON.parse((result.content as any)[0].text).result.total).toBe(1);
      expect(api.last.headers.authorization).toBe(`Bearer ${KEY_A}`);
      expect(api.last.headers['user-agent']).toMatch(/^voicemint-mcp\/.* http$/);
    } finally {
      await client.close();
    }
  });

  it('honours a confirm token across requests, only for the key that previewed', async () => {
    const api = callRoutes();
    const base = await start(api);
    const a = await connect(base, KEY_A);
    const b = await connect(base, KEY_B);
    try {
      const preview = await a.callTool({ name: 'place_call', arguments: PLACE });
      const token = JSON.parse((preview.content as any)[0].text).confirm_token;
      const stolen = await b.callTool({ name: 'place_call', arguments: { ...PLACE, confirm_token: token } });
      expect(stolen.isError).toBe(true);
      expect(api.seen()).not.toContain('POST /agents/calls');
      const done = await a.callTool({ name: 'place_call', arguments: { ...PLACE, confirm_token: token } });
      expect(done.isError).toBeFalsy();
      expect(api.last.headers.authorization).toBe(`Bearer ${KEY_A}`);
      expect(api.seen().filter((s) => s === 'POST /agents/calls')).toHaveLength(1);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
