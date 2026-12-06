import { describe, expect, it } from 'vitest';

import { ApiError, ConnectionError, DEFAULT_BASE_URL, VoiceMintClient, VoiceMintError } from '../src/client.js';
import { BASE, KEY, respond, routedApi } from './helpers.js';

function client(fetch: any, sleeps: number[] = []) {
  return new VoiceMintClient({ apiKey: KEY, baseUrl: `${BASE}/`, fetch, sleep: async (ms) => void sleeps.push(ms) });
}

describe('VoiceMintClient', () => {
  it('needs a key', () => {
    const saved = process.env.VOICEMINT_API_KEY;
    delete process.env.VOICEMINT_API_KEY;
    try {
      expect(() => new VoiceMintClient()).toThrow(VoiceMintError);
    } finally {
      if (saved !== undefined) process.env.VOICEMINT_API_KEY = saved;
    }
  });

  it('defaults to the developer API address unless VOICEMINT_BASE_URL is set', () => {
    const saved = process.env.VOICEMINT_BASE_URL;
    delete process.env.VOICEMINT_BASE_URL;
    try {
      expect(DEFAULT_BASE_URL).toBe('https://api.voicemint.io/api/v1');
      expect(new VoiceMintClient({ apiKey: KEY }).baseUrl).toBe('https://api.voicemint.io/api/v1');
    } finally {
      if (saved !== undefined) process.env.VOICEMINT_BASE_URL = saved;
    }
  });

  it('sends the key, JSON and query; drops empty params; trims the base URL', async () => {
    const api = routedApi({ 'POST /agents': [201, { id: 'a1' }] });
    const out = await client(api.fetch).request('POST', '/agents', { json: { name: 'x' }, params: { a: 1, b: undefined } });
    expect(out).toEqual({ id: 'a1' });
    expect(api.last.url.toString()).toBe(`${BASE}/agents?a=1`);
    expect(api.last.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'content-type': 'application/json' });
    expect(api.last.body).toEqual({ name: 'x' });
  });

  it('retries 429 (Retry-After) and 5xx for GET, but not 5xx for POST', async () => {
    const replies = [
      new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
      respond(503, { detail: 'busy' }),
      respond(200, { ok: true }),
    ];
    const sleeps: number[] = [];
    const calls: string[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      return replies.shift()!;
    };
    expect(await client(fetch, sleeps).request('GET', '/x')).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(sleeps[0]).toBe(2000);

    const post = async () => respond(502, { detail: 'bad gateway' });
    await expect(client(post).request('POST', '/agents/calls', { json: {} })).rejects.toMatchObject({ status: 502 });
  });

  it('maps errors: detail text, status, body; connection errors', async () => {
    const api = routedApi({ 'GET /agents/x': [403, { detail: { message: 'Outside the key permissions' } }] });
    const err = await client(api.fetch).request('GET', '/agents/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe('Outside the key permissions');
    const down = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(client(down).request('POST', '/agents')).rejects.toBeInstanceOf(ConnectionError);
  });
});
