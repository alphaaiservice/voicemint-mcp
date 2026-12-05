/**
 * A small typed client for the VoiceMint public API: bearer key, base URL,
 * timeout, JSON in/out and the same retry rules as the official SDKs
 * (429 always; 5xx and connection errors only for idempotent methods, because
 * a POST may already have placed a call or spent credits).
 */
import { VERSION } from './version.js';

export const DEFAULT_BASE_URL = 'https://voicemint-api.alphaaiservice.com/api/v1';
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 2;
const MAX_RETRY_AFTER_SECONDS = 60;
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;
export type QueryValue = string | number | boolean | null | undefined;

export interface ClientOptions {
  /** Secret key (`vm_sk_live_…` / `vm_sk_test_…`). Defaults to `VOICEMINT_API_KEY`. */
  apiKey?: string | undefined;
  /** Defaults to `VOICEMINT_BASE_URL`, then production. */
  baseUrl?: string | undefined;
  timeoutMs?: number;
  maxRetries?: number;
  /** Sent as User-Agent (the server logs which client called). */
  userAgent?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  json?: unknown;
  params?: Record<string, QueryValue>;
  headers?: Record<string, string>;
}

/** Base class for every error this client throws. */
export class VoiceMintError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The API answered with an error status; `message` is its `detail` text. */
export class ApiError extends VoiceMintError {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
}

/** The API could not be reached (or timed out). */
export class ConnectionError extends VoiceMintError {}

function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

function detail(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'detail' in body) {
    const d = (body as { detail: unknown }).detail;
    if (typeof d === 'string') return d;
    if (d && typeof d === 'object' && 'message' in d && typeof (d as { message: unknown }).message === 'string') {
      return (d as { message: string }).message;
    }
    return JSON.stringify(d);
  }
  if (typeof body === 'string' && body) return body.slice(0, 500);
  return `HTTP ${status}`;
}

function retryAfterSeconds(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, (at - Date.now()) / 1000);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class VoiceMintClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly userAgent: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ClientOptions = {}) {
    const apiKey = options.apiKey ?? env('VOICEMINT_API_KEY');
    if (!apiKey) throw new VoiceMintError('No API key: set VOICEMINT_API_KEY (a vm_sk_… secret key).');
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? env('VOICEMINT_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this.userAgent = options.userAgent ?? `voicemint-mcp/${VERSION}`;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Call an endpoint; resolves to the parsed JSON body (`null` when empty). */
  async request<T = any>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const verb = method.toUpperCase();
    const url = this.url(path, options.params);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    let body: string | undefined;
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.json);
    }

    for (let attempt = 0; ; attempt++) {
      let response: Response;
      let parsed: unknown;
      try {
        ({ response, parsed } = await this.once(url, verb, headers, body));
      } catch (err) {
        if (attempt >= this.maxRetries || !IDEMPOTENT.has(verb)) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new ConnectionError(`Could not reach the VoiceMint API: ${msg}`, { cause: err });
        }
        await this.sleep(this.backoff(attempt));
        continue;
      }
      if (response.status < 400) return (parsed ?? null) as T;
      const retryAfter = retryAfterSeconds(response.headers.get('retry-after'));
      const error = new ApiError(detail(parsed, response.status), response.status, parsed ?? null, retryAfter);
      if (attempt < this.maxRetries && response.status === 429) {
        await this.sleep(Math.min(retryAfter ?? this.backoff(attempt) / 1000, MAX_RETRY_AFTER_SECONDS) * 1000);
        continue;
      }
      if (attempt < this.maxRetries && response.status >= 500 && IDEMPOTENT.has(verb)) {
        await this.sleep(this.backoff(attempt));
        continue;
      }
      throw error;
    }
  }

  private url(path: string, params?: Record<string, QueryValue>): string {
    const base = `${this.baseUrl}/${path.replace(/^\/+/, '')}`;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null) qs.append(k, String(v));
    const s = qs.toString();
    return s ? `${base}?${s}` : base;
  }

  private async once(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<{ response: Response; parsed: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${this.timeoutMs} ms`)), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, { method, headers, body: body ?? null, signal: controller.signal });
      const text = response.status === 204 ? '' : await response.text();
      let parsed: unknown = undefined;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      return { response, parsed };
    } finally {
      clearTimeout(timer);
    }
  }

  private backoff(attempt: number): number {
    return Math.min(500 * 2 ** attempt, 8_000) * (0.75 + Math.random() * 0.5);
  }
}
