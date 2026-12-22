// The Streamable HTTP entry: health endpoints, auth, a real MCP client over
// HTTP calling a tool with the caller's key, and confirm tokens shared across
// stateless requests but bound to the key that asked for the preview.
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';

import { loadSpec } from '../src/core.js';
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
    'GET /agents': { items: [{ id: 'a1', name: 'Clinic reminder bot' }], total: 1 },
    'GET /agents/a1': { id: 'a1', name: 'Clinic reminder bot' },
    'GET /agents/numbers': { items: [] },
    'GET /credits/balance': [403, { detail: 'This API key does not have permission for media read access' }],
    'GET /meet/categories': [403, { detail: 'This API key does not have permission for meet read access' }],
    'POST /agents/calls': [201, { call_id: 'c9' }],
  });
const AGENTS_AND_JOBS = loadSpec()
  .tools.filter((t) => t.groups.includes('agents') || t.groups.includes('jobs'))
  .map((t) => t.name);

async function connectWith(base: string, key: string, toolsets: string): Promise<Client> {
  const client = new Client({ name: 'vitest-http', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}`, 'X-VoiceMint-Toolsets': toolsets } },
  });
  await client.connect(transport);
  return client;
}

describe('HTTP entry', () => {
  it('answers /healthz and /readyz without a key', async () => {
    const base = await start(routedApi());
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });
    const ready = await fetch(`${base}/readyz`);
    expect(await ready.json()).toMatchObject({ status: 'ready', tools: loadSpec().tools.length });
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
      // auto: this key may use agents only (media and meet probes answer 403).
      expect(tools.map((t) => t.name)).toEqual(AGENTS_AND_JOBS);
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

  it('detects groups once per key (cached across stateless requests)', async () => {
    const api = callRoutes();
    const base = await start(api);
    const a = await connect(base, KEY_A);
    try {
      await a.listTools();
      await a.listTools();
      await a.callTool({ name: 'list_agents', arguments: {} });
      expect(api.seen().filter((s) => s === 'GET /meet/categories')).toHaveLength(1);
    } finally {
      await a.close();
    }
  });

  it('honours the X-VoiceMint-Toolsets header, and the server default', async () => {
    const api = callRoutes();
    let base = await start(api);
    const music = await connectWith(base, KEY_A, 'music');
    try {
      const names = (await music.listTools()).tools.map((t) => t.name);
      expect(names).toContain('generate_music');
      expect(names).not.toContain('list_agents');
      expect(api.seen()).not.toContain('GET /meet/categories'); // explicit: no detection
    } finally {
      await music.close();
    }
    const bad = await fetch(`${base}/mcp`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { authorization: `Bearer ${KEY_A}`, 'content-type': 'application/json', 'x-voicemint-toolsets': 'agents,bogus' },
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.message).toMatch(/bogus/);

    await new Promise<void>((resolve) => server!.close(() => resolve()));
    base = await start(api, { toolsets: 'image' });
    const img = await connect(base, KEY_B);
    try {
      const names = (await img.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(loadSpec().tools.filter((t) => t.groups.includes('image') || t.groups.includes('jobs')).map((t) => t.name));
    } finally {
      await img.close();
    }
  });

  it('refuses file_path on the hosted server', async () => {
    const api = callRoutes();
    const base = await start(api, { toolsets: 'voice', allowUnconfirmed: true });
    const c = await connect(base, KEY_A);
    try {
      const r = await c.callTool({ name: 'transcribe_audio', arguments: { file_path: '/etc/passwd.mp3' } });
      expect(r.isError).toBe(true);
      expect(JSON.parse((r.content as any)[0].text).error.message).toMatch(/only available with the local/);
      expect(api.seen()).not.toContain('POST /speech-to-text/transcribe');
    } finally {
      await c.close();
    }
  });
});
