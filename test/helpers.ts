import { VoiceMintClient, type FetchLike } from '../src/client.js';
import { ConfirmStore, Toolkit, type ToolkitOptions } from '../src/core.js';

export const KEY = 'vm_sk_test_abc12345';
export const BASE = 'https://api.example.test/api/v1';

export interface Call {
  url: URL;
  method: string;
  path: string;
  headers: Record<string, string>;
  /** JSON body, or a multipart form as {field: value}; files as {filename, size, type}. */
  body: any;
  form: boolean;
}

function formToObject(form: FormData): Record<string, any> {
  const out: Record<string, any> = {};
  form.forEach((value, key) => {
    out[key] = typeof value === 'string' ? value : { filename: (value as File).name, size: value.size, type: value.type };
  });
  return out;
}

type Reply = unknown | [number, unknown] | ((call: Call) => unknown);

/**
 * A routed fetch double: answers `METHOD /path-below-api-v1` (still
 * percent-encoded, no query) from `routes`; unrouted requests answer 404.
 * A route value is a body (200), `[status, body]`, or a function of the call.
 */
export function routedApi(routes: Record<string, Reply> = {}) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const call: Call = {
      url,
      method: String(init.method),
      path: url.pathname.slice('/api/v1'.length),
      headers: Object.fromEntries(
        Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      body:
        typeof init.body === 'string'
          ? JSON.parse(init.body)
          : init.body instanceof FormData
            ? formToObject(init.body)
            : undefined,
      form: init.body instanceof FormData,
    };
    calls.push(call);
    let reply = routes[`${call.method} ${call.path}`];
    if (typeof reply === 'function') reply = (reply as (c: Call) => unknown)(call);
    if (reply === undefined) return respond(404, { detail: `no route ${call.method} ${call.path}` });
    if (reply instanceof Response) return reply;
    if (Array.isArray(reply) && typeof reply[0] === 'number') return respond(reply[0], reply[1]);
    return respond(200, reply);
  };
  return {
    routes,
    calls,
    fetch,
    get last(): Call {
      return calls[calls.length - 1]!;
    },
    seen: () => calls.map((c) => `${c.method} ${c.path}`),
  };
}

export type Api = ReturnType<typeof routedApi>;

export function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function clientFor(api: Api): VoiceMintClient {
  return new VoiceMintClient({ apiKey: KEY, baseUrl: BASE, fetch: api.fetch, sleep: async () => {} });
}

export function kit(api: Api, options: ToolkitOptions = {}): Toolkit {
  return new Toolkit(clientFor(api), { confirm: new ConfirmStore('test-secret'), ...options });
}

export const query = (call: Call) => Object.fromEntries(call.url.searchParams);

/** Audio answer with headers (text-to-speech, voice effects). */
export function audio(headers: Record<string, string>, size = 2048): Response {
  return new Response(new Uint8Array(size), { status: 200, headers: { 'content-type': 'audio/mpeg', ...headers } });
}

export interface ExternalCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: string | undefined;
}

/**
 * A fetch double for third-party hosts (file downloads, signed-link checks):
 * records every request with its headers so tests can prove the API key
 * never goes there. `files` maps a URL to [status, body bytes, headers].
 */
export function externalWeb(files: Record<string, [number, Uint8Array | string, Record<string, string>?]> = {}) {
  const calls: ExternalCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    calls.push({ url: String(input), method: String(init.method ?? 'GET'), headers, redirect: init.redirect });
    const hit = files[String(input)];
    if (!hit) return new Response('not found', { status: 404 });
    const [status, body, extra] = hit;
    return new Response(init.method === 'HEAD' ? null : body, { status, headers: { 'content-type': 'audio/mpeg', ...(extra ?? {}) } });
  };
  return { fetch, calls };
}

/** DNS double: every host resolves to a public address unless listed. */
export const publicDns = (overrides: Record<string, string[]> = {}) => async (host: string) =>
  overrides[host] ?? ['93.184.216.34'];
