/**
 * The tool catalogue, run against the VoiceMint public API.
 *
 * Independent of the MCP transport (stdio and Streamable HTTP share it): the
 * tool / resource / prompt definitions come from `catalogue.json`. Most tools
 * are one API call; a few have a handler (`http.handler`) for multi-step or
 * file work (uploads, audio answers turned into links, jobs). Tools whose
 * `risk` is `confirm` go through a preview + `confirm_token` step first.
 * Tools belong to groups (toolsets.ts); only the enabled groups are served.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { ApiError as APIError, VoiceMintError, type FetchLike, type VoiceMintClient } from './client.js';
import { FileSourceError, checkPublicUrl, describeFile, loadFile, type Lookup } from './files.js';
import {
  JOB_KINDS,
  WAIT_DEFAULT_SECONDS,
  WAIT_MAX_SECONDS,
  classifyLink,
  fetchJob,
  normaliseJob,
  waitForJob,
  type JobKind,
  type JobStatus,
} from './jobs.js';
import { GROUPS, detectToolsets, normalise, type Detection, type Group, type ToolsetChoice } from './toolsets.js';

export const ALLOW_UNCONFIRMED_ENV = 'VOICEMINT_MCP_ALLOW_UNCONFIRMED';
const LOCAL_ARGS = new Set(['confirm_token', 'show_full_numbers', 'idempotency_key']);
/** Inline `data:` URIs longer than this are replaced in results (file bytes are never returned). */
const MAX_INLINE_DATA = 256;
const PLACEHOLDER = /\{(\w+)\}/g;
const PROMPT_ARG = /\{\{(\w+)\}\}/g;
const PHONEISH = /^\+?[\d\s().-]{6,}$/;

export type Json = any;
export type Args = Record<string, Json>;

export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
  /** Tool groups the tool belongs to (served when any of them is enabled). */
  groups: Group[];
  scope: string;
  risk: 'read' | 'low' | 'confirm';
  confirm_when?: Record<string, Json[]>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  http: {
    method: string;
    path: string;
    query?: string[];
    body?: string[];
    idempotency_key?: boolean;
    handler?: string;
    draft_drop_keys?: string[];
    /** Multipart form fields (file tools); `form_json` ones are sent JSON-encoded. */
    form?: string[];
    form_json?: string[];
    /** Values always sent (JSON body or form). */
    fixed?: Record<string, Json>;
    /** audio_link: response header -> result field. */
    link_headers?: Record<string, string>;
    default_filename?: string;
    max_bytes?: number;
    timeout_ms?: number;
    /** The call starts a background job: its kind and the id field in the answer. */
    job?: { kind: JobKind; id_field: string };
  };
  preview?: string;
  /** generation previews: a sentence with {argument} placeholders. */
  preview_summary?: string;
  untrusted?: boolean;
  mask_phones?: boolean;
  result_note?: string;
  input_schema: { type: 'object'; properties: Record<string, any>; required?: string[]; [k: string]: Json };
}

export interface ResourceSpec {
  uri_template: string;
  group?: Group;
  name: string;
  title?: string;
  description?: string;
  mime_type?: string;
  untrusted?: boolean;
  mask_phones?: boolean;
  requests: { key: string; method: string; path: string; params?: Record<string, Json>; pick?: string[] }[];
}

export interface PromptSpec {
  name: string;
  group?: Group;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
  template: string;
}

export interface McpSpec {
  spec_version: number;
  server: { name: string; instructions?: string };
  toolsets?: Record<string, { title: string; permission: string | null; description: string }>;
  confirm_ttl_seconds: number;
  untrusted_note: string;
  phone_keys: string[];
  tools: ToolSpec[];
  resources: ResourceSpec[];
  prompts: PromptSpec[];
}

let cached: McpSpec | undefined;

/** The bundled catalogue (`catalogue.json` next to this module). */
export function loadSpec(): McpSpec {
  cached ??= JSON.parse(readFileSync(new URL('./catalogue.json', import.meta.url), 'utf8')) as McpSpec;
  return cached;
}

/** Stable JSON (sorted keys, no spaces): what a confirm_token signs. */
export function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** `+919876543210` -> `+********3210` (the last four digits stay). */
export function maskNumber(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 6) return value;
  return (value.trim().startsWith('+') ? '+' : '') + '*'.repeat(digits.length - 4) + digits.slice(-4);
}

/** Mask phone-number strings found under `keys` anywhere in `value`. */
export function maskPhones(value: Json, keys: Set<string>): Json {
  if (Array.isArray(value)) return value.map((v) => maskPhones(v, keys));
  if (value && typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      if (keys.has(k.toLowerCase())) {
        if (typeof v === 'string' && PHONEISH.test(v)) {
          out[k] = maskNumber(v);
          continue;
        }
        if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
          out[k] = v.map((x: string) => (PHONEISH.test(x) ? maskNumber(x) : x));
          continue;
        }
      }
      out[k] = maskPhones(v, keys);
    }
    return out;
  }
  return value;
}

/** A tool was called wrongly (unknown tool or argument, bad confirm_token). */
export class ToolError extends VoiceMintError {}

export function renderPath(template: string, args: Args): string {
  return template.replace(PLACEHOLDER, (_, name: string) => {
    const value = args[name];
    if (value === undefined || value === null || value === '') throw new ToolError(`missing required argument ${name}`);
    return encodeURIComponent(String(value));
  });
}

function envFlag(name: string): boolean {
  const v = (typeof process !== 'undefined' ? process.env?.[name] : undefined) ?? '';
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Mints and checks confirm tokens: `<expiry>.<HMAC-SHA256(secret, expiry,
 * subject, tool, canonical args)>`. Tokens are single use and expire after
 * `ttl` seconds. One store is shared by every session of a process, so the
 * HTTP server's per-request toolkits honour each other's tokens; `subject`
 * (a hash of the API key there) stops one key's token working for another.
 */
export class ConfirmStore {
  private readonly secret: Uint8Array;
  private readonly used = new Map<string, number>();

  constructor(
    secret?: Uint8Array | string,
    readonly ttl = 300,
    private readonly clock: () => number = () => Date.now() / 1000,
  ) {
    this.secret = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : (secret ?? randomBytes(32));
  }

  private signature(subject: string, name: string, args: Args, expires: number): string {
    const signed: Args = {};
    for (const [k, v] of Object.entries(args)) if (k !== 'confirm_token') signed[k] = v;
    return createHmac('sha256', this.secret)
      .update(`${expires}.${subject}.${name}.${canonicalJson(signed)}`, 'utf8')
      .digest('hex');
  }

  mint(subject: string, name: string, args: Args): string {
    const expires = Math.floor(this.clock()) + this.ttl;
    return `${expires}.${this.signature(subject, name, args, expires)}`;
  }

  /** Throws unless `token` was minted for exactly these arguments, is unexpired and unused. */
  verify(subject: string, name: string, args: Args, token: string): void {
    const failure = new ToolError(
      'confirm_token is invalid, expired, already used, or the arguments changed. ' +
        'Call the tool again without confirm_token to get a new preview, and show it to the user.',
    );
    const text = String(token);
    const dot = text.indexOf('.');
    const expiresS = dot > 0 ? text.slice(0, dot) : '';
    const sig = dot > 0 ? text.slice(dot + 1) : '';
    if (!/^\d+$/.test(expiresS) || !sig) throw failure;
    const expires = Number(expiresS);
    const now = Math.floor(this.clock());
    if (now > expires) throw failure;
    const expected = Buffer.from(this.signature(subject, name, args, expires), 'utf8');
    const given = Buffer.from(sig, 'utf8');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw failure;
    for (const [usedToken, exp] of this.used) if (exp < now) this.used.delete(usedToken);
    if (this.used.has(text)) throw failure;
    this.used.set(text, expires);
  }
}

export interface ToolkitOptions {
  spec?: McpSpec;
  /**
   * Tool groups to serve (`jobs` is always added), or `'auto'` to ask the API
   * which permissions the key has. Default: every group.
   */
  toolsets?: Iterable<string> | ToolsetChoice;
  /** How `'auto'` detects (the HTTP server passes a cached one). Default: detectToolsets. */
  detect?: () => Promise<Detection>;
  /** Allow `file_path` arguments (the stdio server only). Default false. */
  allowLocalFiles?: boolean;
  /** fetch for third-party URLs (file_url downloads, link checks); never given the API key. */
  fetchExternal?: FetchLike;
  /** DNS lookup for the private-address check (tests). */
  lookup?: Lookup;
  /** Sleep used by wait_for_job (tests). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Shared token store; a private one (random secret) by default. */
  confirm?: ConfirmStore;
  /** Who tokens are bound to (the HTTP server passes a hash of the API key). */
  subject?: string;
  /** Skip previews (also `VOICEMINT_MCP_ALLOW_UNCONFIRMED=1`). Unsafe. */
  allowUnconfirmed?: boolean;
}

export type Envelope = Record<string, Json>;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs the catalogue's tools, resources and prompts for one API key. */
export class Toolkit {
  readonly spec: McpSpec;
  readonly ttl: number;
  readonly allowUnconfirmed: boolean;
  readonly allowLocalFiles: boolean;
  readonly confirm: ConfirmStore;
  private readonly subject: string;
  private readonly phoneKeys: Set<string>;
  private readonly options: ToolkitOptions;
  private enabled: Set<Group> | undefined;
  private detecting: Promise<void> | undefined;
  /** How the groups were chosen: `explicit`, `all`, or the auto-detection. */
  selection: { mode: 'explicit' | 'all' | 'auto'; detection?: Detection } = { mode: 'all' };

  constructor(
    readonly client: VoiceMintClient,
    options: ToolkitOptions = {},
  ) {
    this.options = options;
    this.spec = options.spec ?? loadSpec();
    this.confirm = options.confirm ?? new ConfirmStore(undefined, this.spec.confirm_ttl_seconds ?? 300);
    this.ttl = this.confirm.ttl;
    this.subject = options.subject ?? '';
    this.phoneKeys = new Set((this.spec.phone_keys ?? []).map((k) => k.toLowerCase()));
    this.allowUnconfirmed = options.allowUnconfirmed ?? envFlag(ALLOW_UNCONFIRMED_ENV);
    this.allowLocalFiles = options.allowLocalFiles ?? false;
    const choice = options.toolsets;
    if (choice === undefined) {
      this.enabled = new Set(GROUPS);
    } else if (choice !== 'auto') {
      const names = [...choice];
      const unknown = names.filter((n) => !(GROUPS as readonly string[]).includes(n));
      if (unknown.length) throw new ToolError(`Unknown toolset(s) ${unknown.join(', ')}`);
      this.enabled = new Set(normalise(names));
      this.selection = { mode: 'explicit' };
    } else {
      this.selection = { mode: 'auto' };
    }
  }

  /** Resolve `'auto'` group selection (one probe round per toolkit). Idempotent. */
  async ready(): Promise<this> {
    if (this.enabled) return this;
    this.detecting ??= (async () => {
      const detection = await (this.options.detect ?? (() => detectToolsets(this.client)))();
      this.enabled = new Set(detection.groups);
      this.selection = { mode: 'auto', detection };
    })();
    await this.detecting;
    return this;
  }

  /** The enabled groups (in catalogue order). Call ready() first in auto mode. */
  get groups(): Group[] {
    return GROUPS.filter((g) => this.enabled?.has(g));
  }

  private on(groups: Group[] | Group | undefined): boolean {
    if (!this.enabled) throw new ToolError('Tool groups are not resolved yet (call ready()).');
    if (groups === undefined) return true;
    return (Array.isArray(groups) ? groups : [groups]).some((g) => this.enabled!.has(g));
  }

  // -- catalogue -------------------------------------------------------------

  /** Tools of the enabled groups. */
  get tools(): ToolSpec[] {
    return this.spec.tools.filter((t) => this.on(t.groups));
  }

  get resources(): ResourceSpec[] {
    return (this.spec.resources ?? []).filter((r) => this.on(r.group));
  }

  get prompts(): Map<string, PromptSpec> {
    return new Map((this.spec.prompts ?? []).filter((p) => this.on(p.group)).map((p) => [p.name, p]));
  }

  /** Server instructions: the catalogue's, plus which groups are on. */
  instructions(): string {
    const base = this.spec.server?.instructions ?? '';
    if (!this.enabled) return base;
    const off = GROUPS.filter((g) => !this.enabled!.has(g));
    return `${base} Enabled tool groups: ${this.groups.join(', ')}.${off.length ? ` Not enabled: ${off.join(', ')}.` : ''}`;
  }

  tool(name: string): ToolSpec {
    const tool = this.spec.tools.find((t) => t.name === name);
    if (!tool) throw new ToolError(`Unknown tool '${name}'`);
    if (!this.on(tool.groups)) {
      throw new ToolError(
        `Tool '${name}' is in the ${tool.groups.join('/')} group, which is not enabled on this server ` +
          `(enabled: ${this.groups.join(', ')}).`,
      );
    }
    return tool;
  }

  needsConfirmation(tool: ToolSpec, args: Args): boolean {
    if (tool.risk !== 'confirm') return false;
    if (!tool.confirm_when) return true;
    return Object.entries(tool.confirm_when).some(([field, values]) => values.includes(args[field]));
  }

  checkArgs(tool: ToolSpec, args: Args): Args {
    const props = tool.input_schema.properties ?? {};
    const unknown = Object.keys(args).filter((k) => !(k in props)).sort();
    if (unknown.length) throw new ToolError(`${tool.name}: unknown argument(s) ${unknown.join(', ')}`);
    const missing = (tool.input_schema.required ?? []).filter(
      (k) => args[k] === undefined || args[k] === null || args[k] === '',
    );
    if (missing.length) throw new ToolError(`${tool.name}: missing required argument(s) ${missing.join(', ')}`);
    for (const [key, prop] of Object.entries(props)) {
      if (Array.isArray(prop.enum) && args[key] !== undefined && args[key] !== null && !prop.enum.includes(args[key])) {
        throw new ToolError(`${tool.name}: ${key} must be one of ${prop.enum.join(', ')}`);
      }
    }
    const out: Args = {};
    for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) out[k] = v;
    return out;
  }

  // -- confirmation ----------------------------------------------------------

  mintToken(name: string, args: Args): string {
    return this.confirm.mint(this.subject, name, args);
  }

  verifyToken(name: string, args: Args, token: string): void {
    this.confirm.verify(this.subject, name, args, token);
  }

  // -- running a tool --------------------------------------------------------

  /**
   * Run a tool the way an MCP client would: resolves to `{ payload, isError }`.
   * A confirm-tool called without `confirm_token` returns a preview and a token
   * instead of running (unless unconfirmed calls are allowed).
   */
  async call(name: string, argumentsIn: Args = {}): Promise<{ payload: Envelope; isError: boolean }> {
    try {
      await this.ready();
      const tool = this.tool(name);
      const args = this.checkArgs(tool, { ...(argumentsIn ?? {}) });
      if (this.needsConfirmation(tool, args) && !this.allowUnconfirmed) {
        const token = args.confirm_token;
        if (!token) return { payload: await this.confirmationRequest(tool, args), isError: false };
        this.verifyToken(name, args, token);
      }
      return { payload: await this.execute(tool, args), isError: false };
    } catch (err) {
      if (err instanceof ToolError || err instanceof FileSourceError) {
        return { payload: { error: { type: 'tool_error', message: err.message } }, isError: true };
      }
      if (err instanceof APIError) {
        return {
          payload: { error: { type: 'api_error', status: err.status, message: err.message, body: err.body ?? null } },
          isError: true,
        };
      }
      if (err instanceof VoiceMintError) return { payload: { error: { type: err.name, message: err.message } }, isError: true };
      throw err;
    }
  }

  async confirmationRequest(tool: ToolSpec, args: Args): Promise<Envelope> {
    return {
      status: 'confirmation_required',
      tool: tool.name,
      preview: await this.preview(tool, args),
      confirm_token: this.mintToken(tool.name, args),
      expires_in_seconds: this.ttl,
      next_step:
        `Show this preview to the user and ask them to confirm. Only after they explicitly agree, ` +
        `call ${tool.name} again with exactly the same arguments plus "confirm_token". ` +
        "Never confirm on the user's behalf.",
    };
  }

  async preview(tool: ToolSpec, args: Args): Promise<Envelope> {
    const builder = tool.preview ? PREVIEWS[tool.preview] : undefined;
    if (!builder) return { summary: `Run ${tool.name}.`, arguments: publicArgs(args) };
    return builder(this, tool.preview === 'generation' ? { ...args, __tool: tool.name } : { ...args });
  }

  async execute(tool: ToolSpec, args: Args): Promise<Envelope> {
    const http = tool.http;
    const custom = http.handler ? HANDLERS[http.handler] : undefined;
    if (http.handler && http.handler !== 'draft_merge' && !custom) throw new ToolError(`${tool.name}: unknown handler`);
    if (custom) {
      const out = await custom(this, tool, args);
      return this.wrap(tool, args, out.data, out.extra);
    }
    const path = renderPath(http.path, args);
    let params: Record<string, Json> | undefined;
    for (const k of http.query ?? []) {
      if (args[k] !== undefined && args[k] !== null) (params ??= {})[k] = args[k];
    }
    let body: Args | undefined;
    if (http.body) {
      body = { ...(http.fixed ?? {}) };
      for (const k of http.body) if (args[k] !== undefined && args[k] !== null) body[k] = args[k];
    }
    let idem: string | undefined;
    const headers: Record<string, string> = {};
    if (http.idempotency_key) {
      idem = args.idempotency_key || randomUUID();
      headers['Idempotency-Key'] = idem as string;
    }

    let data: Json;
    if (http.handler === 'draft_merge') {
      data = await this.draftMerge(tool, args, body ?? {});
    } else {
      data = await this.client.request(http.method, path, {
        ...(body !== undefined ? { json: body } : {}),
        ...(params ? { params } : {}),
        ...(idem ? { headers } : {}),
        ...(http.timeout_ms ? { timeoutMs: http.timeout_ms } : {}),
      });
    }
    return this.wrap(tool, args, data, idem ? { idempotency_key: idem } : {});
  }

  /** The result envelope: masking, warnings, job hints, no inline file data. */
  private wrap(tool: ToolSpec, args: Args, dataIn: Json, extra: Envelope = {}): Envelope {
    let data = stripInlineData(dataIn);
    if (tool.mask_phones && !args.show_full_numbers) data = maskPhones(data, this.phoneKeys);
    const envelope: Envelope = {};
    if (tool.untrusted) envelope.untrusted_content_warning = this.spec.untrusted_note;
    if (tool.result_note) envelope.note = tool.result_note;
    Object.assign(envelope, extra);
    const job = tool.http.job;
    if (job && data && typeof data === 'object' && data[job.id_field] != null) {
      envelope.job = { kind: job.kind, job_id: data[job.id_field] };
      if (job.kind !== 'dubbing') {
        envelope.next_step =
          `Started in the background. Call wait_for_job with kind "${job.kind}" and job_id ${JSON.stringify(data[job.id_field])}, ` +
          'then get_download_link for the result.';
      }
    }
    envelope.result = data ?? null;
    return envelope;
  }

  // -- files and links -------------------------------------------------------

  /** The file argument (file_url / file_path) as an upload. */
  async file(tool: ToolSpec, args: Args) {
    return loadFile(
      args,
      {
        allowLocalFiles: this.allowLocalFiles,
        ...(this.options.fetchExternal ? { fetch: this.options.fetchExternal } : {}),
        ...(this.options.lookup ? { lookup: this.options.lookup } : {}),
        ...(tool.http.max_bytes ? { maxBytes: tool.http.max_bytes } : {}),
      },
      tool.http.default_filename,
    );
  }

  /** A multipart form: the file, the tool's form fields and fixed values. */
  async form(tool: ToolSpec, args: Args): Promise<FormData> {
    const file = await this.file(tool, args);
    const form = new FormData();
    form.append('file', file.blob, file.filename);
    const asJson = new Set(tool.http.form_json ?? []);
    const fields: Args = { ...(tool.http.fixed ?? {}) };
    for (const k of tool.http.form ?? []) if (args[k] !== undefined && args[k] !== null) fields[k] = args[k];
    for (const [k, v] of Object.entries(fields)) {
      form.append(k, asJson.has(k) || (typeof v === 'object' && v !== null) ? JSON.stringify(v) : String(v));
    }
    return form;
  }

  /** HEAD a storage link WITHOUT the API key (public addresses only). */
  async checkLink(url: string): Promise<Envelope> {
    try {
      await checkPublicUrl(url, this.options.lookup, 'url');
    } catch (err) {
      return { reachable: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const fetchImpl: FetchLike = this.options.fetchExternal ?? ((input, init) => fetch(input, init));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timed out')), 10_000);
    try {
      const r = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal: controller.signal });
      return {
        reachable: r.status < 400,
        status: r.status,
        content_type: r.headers.get('content-type'),
        content_length: r.headers.get('content-length') ? Number(r.headers.get('content-length')) : null,
      };
    } catch (err) {
      return { reachable: false, reason: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  async job(kind: JobKind, id: string): Promise<JobStatus> {
    const record = await fetchJob(this.client, kind, id);
    return normaliseJob(kind, id, stripInlineData(record), this.client.origin);
  }

  get sleep(): (ms: number) => Promise<void> {
    return this.options.sleep ?? defaultSleep;
  }

  get now(): () => number {
    return this.options.now ?? (() => Date.now());
  }

  private async draftMerge(tool: ToolSpec, args: Args, changes: Args): Promise<Json> {
    const agent = encodeURIComponent(String(args.agent_id));
    const draft = await this.client.request(`GET`, `/agents/${agent}/draft`);
    let base: Args;
    if (draft && typeof draft === 'object' && draft.config && typeof draft.config === 'object') {
      base = { ...draft.config };
    } else {
      const live = (await this.client.request('GET', `/agents/${agent}`)) ?? {};
      const drop = new Set(tool.http.draft_drop_keys ?? []);
      base = {};
      for (const [k, v] of Object.entries(live)) if (!drop.has(k)) base[k] = v;
    }
    return this.client.request(tool.http.method, renderPath(tool.http.path, args), { json: { ...base, ...changes } });
  }

  // -- resources -------------------------------------------------------------

  matchResource(uri: string): { resource: ResourceSpec; params: Record<string, string> } {
    for (const resource of this.resources) {
      const names: string[] = [];
      const pattern = resource.uri_template
        .split(/(\{\w+\})/)
        .map((part) => {
          const m = /^\{(\w+)\}$/.exec(part);
          if (m) {
            names.push(m[1]!);
            return '([^/]+)';
          }
          return escapeRegex(part);
        })
        .join('');
      const match = new RegExp(`^${pattern}$`).exec(uri);
      if (match) {
        const params: Record<string, string> = {};
        names.forEach((n, i) => (params[n] = decodeURIComponent(match[i + 1]!)));
        return { resource, params };
      }
    }
    throw new ToolError(`Unknown resource '${uri}'`);
  }

  async readResource(uri: string): Promise<string> {
    await this.ready();
    const { resource, params } = this.matchResource(uri);
    const results: Record<string, Json> = {};
    for (const req of resource.requests) {
      let data = await this.client.request(req.method, renderPath(req.path, params), req.params ? { params: req.params } : {});
      if (req.pick && data && typeof data === 'object') {
        const picked: Args = {};
        for (const k of req.pick) picked[k] = data[k] ?? null;
        data = picked;
      }
      results[req.key] = data ?? null;
    }
    let data: Json = stripInlineData(resource.requests.length === 1 ? results[resource.requests[0]!.key] : results);
    if (resource.mask_phones) data = maskPhones(data, this.phoneKeys);
    const envelope: Envelope = {};
    if (resource.untrusted) envelope.untrusted_content_warning = this.spec.untrusted_note;
    envelope.result = data;
    return JSON.stringify(envelope, null, 2);
  }

  // -- prompts ---------------------------------------------------------------

  renderPrompt(name: string, args: Record<string, string | undefined> = {}): string {
    const prompt = this.on(undefined) ? this.prompts.get(name) : undefined;
    if (!prompt) throw new ToolError(`Unknown prompt '${name}'`);
    for (const arg of prompt.arguments ?? []) {
      if (arg.required && !args[arg.name]) throw new ToolError(`${name}: missing required argument ${arg.name}`);
    }
    return prompt.template.replace(PROMPT_ARG, (_, key: string) => (args[key] ? String(args[key]) : '(not given)'));
  }
}

/** Replace long inline `data:` URIs (file bytes) anywhere in `value`. */
export function stripInlineData(value: Json): Json {
  if (typeof value === 'string') {
    return value.startsWith('data:') && value.length > MAX_INLINE_DATA
      ? `[inline file data omitted (${value.length} characters); file contents are never returned]`
      : value;
  }
  if (Array.isArray(value)) return value.map(stripInlineData);
  if (value && typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) out[k] = stripInlineData(v);
    return out;
  }
  return value;
}

function publicArgs(args: Args): Args {
  const out: Args = {};
  for (const [k, v] of Object.entries(args)) if (!LOCAL_ARGS.has(k)) out[k] = v;
  return out;
}

/** A preview lookup that must not stop the preview: errors become a note. */
async function safe(p: Promise<Json>): Promise<Json> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof VoiceMintError) return { _unavailable: String(err instanceof APIError ? `${err.status}: ${err.message}` : err.message) };
    throw err;
  }
}

function ok(v: Json): boolean {
  return !!v && typeof v === 'object' && !('_unavailable' in v);
}

const enc = (v: Json) => encodeURIComponent(String(v));

type PreviewBuilder = (kit: Toolkit, args: Args) => Promise<Envelope>;

const CREDIT_NOTE =
  'Credits are charged per generation (the API gives no estimate before it runs); if the balance is too low the ' +
  'API refuses with 402 and nothing is charged.';

async function balanceOf(kit: Toolkit): Promise<Json> {
  const balance = await safe(kit.client.request('GET', '/credits/balance'));
  return ok(balance) ? balance.total_available ?? null : null;
}

/** Fill `{name}` placeholders of a preview sentence ("default" when not given). */
function summaryFrom(template: string, values: Args): string {
  return template.replace(PLACEHOLDER, (_, key: string) => {
    const v = values[key];
    if (v === undefined || v === null || v === '') return 'default';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

const PREVIEWS: Record<string, PreviewBuilder> = {
  /** Every paid generation: what will be made, the input file, the balance. */
  async generation(kit, args) {
    const tool = kit.tool(String(args.__tool));
    delete args.__tool;
    const file = describeFile(args);
    const values: Args = {
      ...args,
      file: file ?? 'given file',
      text_chars: typeof args.text === 'string' ? args.text.length : undefined,
      effects_count: Array.isArray(args.effects) ? args.effects.length : undefined,
      target: args.generation_id ? `generation ${args.generation_id}` : (file ?? 'the image'),
    };
    const out: Envelope = {
      summary: summaryFrom(tool.preview_summary ?? `Run ${tool.name}.`, values),
      will_generate: publicArgs(args),
    };
    if (file) out.input_file = file;
    if (tool.http.job) out.runs_in_background = `yes: follow it with wait_for_job (kind ${tool.http.job.kind})`;
    out.credits = { balance: await balanceOf(kit), estimate: null, note: CREDIT_NOTE };
    return out;
  },

  async delete_voice(kit, args) {
    const voice = await safe(kit.client.request('GET', `/voice-cloning/voice/${enc(args.voice_id)}`));
    const name = ok(voice) ? voice.name ?? voice.voice_name ?? args.voice_id : args.voice_id;
    return {
      summary: `Delete the cloned voice '${name}' for good. Anything that uses it (agents, saved settings) will stop working with it.`,
      voice: ok(voice)
        ? { id: args.voice_id, name, status: voice.status ?? null, created_at: voice.created_at ?? null }
        : { id: args.voice_id, lookup_error: voice._unavailable },
    };
  },

  async place_call(kit, args) {
    const req = (m: string, p: string) => kit.client.request(m, p);
    const agent = await safe(req('GET', `/agents/${enc(args.agent_id)}`));
    const numbers = await safe(req('GET', '/agents/numbers'));
    const balance = await safe(req('GET', '/credits/balance'));
    const agentName = ok(agent) ? agent.name : null;
    let fromDesc: Json = "the account's default number";
    if (args.from_number_id) {
      const items: Json[] = ok(numbers) ? numbers.items ?? [] : [];
      const match = items.find((n) => n.id === args.from_number_id);
      fromDesc = match
        ? { id: match.id ?? null, number: match.number ?? null, provider: match.provider ?? null }
        : `number id ${args.from_number_id} (not found among the account's numbers: the API will refuse it)`;
    }
    const fromText = typeof fromDesc === 'object' ? fromDesc.number : fromDesc;
    return {
      summary: `Agent '${agentName ?? args.agent_id}' will phone ${args.to} from ${fromText} now. A real phone rings.`,
      to: args.to,
      from_number: fromDesc,
      agent: ok(agent)
        ? { id: args.agent_id, name: agentName ?? null, live_version: agent.live_version ?? null }
        : { id: args.agent_id, lookup_error: agent._unavailable },
      purpose: args.purpose ?? 'service',
      variables: args.variables ?? {},
      credits: {
        balance: ok(balance) ? balance.total_available ?? null : null,
        note:
          'A few minutes of call credits are held when the call starts and the unused part is ' +
          'returned when it ends; calls are billed per started minute.',
      },
    };
  },

  async control_campaign(kit, args) {
    const camp = await safe(kit.client.request('GET', `/agents/campaigns/${enc(args.campaign_id)}`));
    const balance = await safe(kit.client.request('GET', '/credits/balance'));
    const action = args.action;
    if (!ok(camp)) return { summary: `${action} campaign ${args.campaign_id}.`, lookup_error: camp._unavailable };
    const counts = camp.counts ?? {};
    const progress = camp.progress ?? {};
    const credits = camp.credits ?? {};
    const name = camp.name || args.campaign_id;
    const pending = counts.pending ?? 0;
    const summary =
      action === 'start'
        ? `Start campaign '${name}': agent ${camp.agent_id ?? null} begins dialling ${pending} pending contact(s) ` +
          `(of ${progress.total ?? 0}) from ${camp.from_number || 'the default number'}.`
        : `Cancel campaign '${name}' for good: ${pending} pending contact(s) will not be called. This cannot be undone.`;
    const campaign: Args = {};
    for (const k of ['id', 'name', 'status', 'agent_id', 'from_number', 'purpose', 'start_at', 'window', 'concurrency']) {
      campaign[k] = camp[k] ?? null;
    }
    return {
      summary,
      action,
      campaign,
      contacts: { total: progress.total ?? 0, pending, done: progress.done ?? 0 },
      in_window_now: camp.in_window_now ?? null,
      next_window_at: camp.next_window_at ?? null,
      credits: {
        estimate: credits.estimate ?? null,
        per_minute: credits.per_minute ?? null,
        reserved_per_call: credits.reserved_per_call ?? null,
        balance: ok(balance) ? balance.total_available ?? null : null,
      },
    };
  },

  async publish_agent_version(kit, args) {
    const agentPath = `/agents/${enc(args.agent_id)}`;
    const agent = await safe(kit.client.request('GET', agentPath));
    const draft = await safe(kit.client.request('GET', `${agentPath}/draft`));
    const name = ok(agent) ? agent.name : args.agent_id;
    const out: Envelope = {
      agent: { id: args.agent_id, name, live_version: ok(agent) ? agent.live_version ?? null : null },
      note: args.note ?? '',
    };
    if (!ok(draft) || !draft.config || typeof draft.config !== 'object') {
      out.summary = `Agent '${name}' has no unpublished draft: publishing will fail (409).`;
      out.changed_fields = [];
      return out;
    }
    const changed = Object.keys(draft.config)
      .filter((k) => !ok(agent) || canonicalJson(agent[k] ?? null) !== canonicalJson(draft.config[k] ?? null))
      .sort();
    out.summary =
      `Make the draft of agent '${name}' live as a new version. Calls and campaigns use it at once. ` +
      `Changed: ${changed.join(', ') || 'nothing visible'}.`;
    out.changed_fields = changed;
    out.draft_updated_at = draft.updated_at ?? null;
    return out;
  },

  async run_workflow(kit, args) {
    const wf = await safe(kit.client.request('GET', `/agents/workflows/${enc(args.workflow_id)}`));
    const name = ok(wf) ? wf.name : args.workflow_id;
    const workflow: Args = {};
    if (ok(wf)) for (const k of ['id', 'name', 'status', 'trigger']) workflow[k] = wf[k] ?? null;
    else workflow.id = args.workflow_id;
    return {
      summary: `Run workflow '${name}' now. Its steps may place calls, send messages or call webhooks.`,
      workflow,
      input: args.input ?? {},
    };
  },
};

// -- handlers: tools that are more than one JSON call -------------------------

type Handler = (kit: Toolkit, tool: ToolSpec, args: Args) => Promise<{ data: Json; extra?: Envelope }>;

const AUDIO_ACCEPT = { Accept: 'audio/*, application/json' };

function pick(args: Args, keys: string[] | undefined): Args {
  const out: Args = {};
  for (const k of keys ?? []) if (args[k] !== undefined && args[k] !== null) out[k] = args[k];
  return out;
}

function jobArgs(args: Args): { kind: JobKind; id: string } {
  if (!JOB_KINDS.includes(args.kind)) throw new ToolError(`kind must be one of ${JOB_KINDS.join(', ')}`);
  if (args.job_id === undefined || args.job_id === null || args.job_id === '') throw new ToolError('missing required argument job_id');
  return { kind: args.kind, id: String(args.job_id) };
}

const LINK_HELP =
  'storage links open directly (no key) and may expire: share them as they are. api links need the user\'s own ' +
  'API key, e.g. curl -H "Authorization: Bearer $VOICEMINT_API_KEY" -o file "<url>"; this server never reveals or ' +
  'sends the key anywhere else.';

const HANDLERS: Record<string, Handler> = {
  /** An endpoint that answers with audio: keep the stored-copy link from the headers, drop the bytes. */
  async audio_link(kit, tool, args) {
    const http = tool.http;
    const options: Record<string, Json> = { headers: AUDIO_ACCEPT, ...(http.timeout_ms ? { timeoutMs: http.timeout_ms } : {}) };
    if (http.form) options.form = await kit.form(tool, args);
    else options.json = { ...(http.fixed ?? {}), ...pick(args, http.body) };
    const raw = await kit.client.requestRaw(http.method, renderPath(http.path, args), options);
    const data: Args = {};
    for (const [header, field] of Object.entries(http.link_headers ?? {})) {
      const value = raw.headers[header] || null;
      data[field] = field === 'generation_seconds' && value !== null && Number.isFinite(Number(value)) ? Number(value) : value;
    }
    if (typeof data.audio_url === 'string') {
      const link = classifyLink(data.audio_url, kit.client.origin);
      if ('url' in link) {
        data.audio_url = link.url;
        data.requires_api_key = link.type === 'api';
      }
    } else {
      data.note = 'The audio was made but the API returned no stored link for it; file contents are not returned.';
    }
    data.content_type = raw.contentType || null;
    data.size_bytes = raw.bytes;
    return { data };
  },

  /** A file upload (multipart) answered with JSON. */
  async multipart(kit, tool, args) {
    const http = tool.http;
    const form = await kit.form(tool, args);
    const params = pick(args, http.query);
    return {
      data: await kit.client.request(http.method, renderPath(http.path, args), {
        form,
        ...(Object.keys(params).length ? { params } : {}),
        ...(http.timeout_ms ? { timeoutMs: http.timeout_ms } : {}),
      }),
    };
  },

  async list_voices(kit, _tool, args) {
    if (args.kind === 'cloned') {
      return { data: await kit.client.request('GET', '/voice-cloning/voices', { params: pick(args, ['status']) }) };
    }
    return { data: await kit.client.request('GET', '/voice-profiles/catalog', { params: pick(args, ['category', 'skip', 'limit']) }) };
  },

  /** generate-async takes {style, parameters}: the friendly arguments go into parameters. */
  async music_async(kit, tool, args) {
    const parameters: Args = { ...(args.parameters ?? {}) };
    const map: Record<string, string> = { duration_seconds: 'duration', tempo_bpm: 'tempo', mood: 'mood', key: 'key', instruments: 'instruments' };
    for (const [arg, param] of Object.entries(map)) if (args[arg] !== undefined && args[arg] !== null) parameters[param] = args[arg];
    return { data: await kit.client.request(tool.http.method, tool.http.path, { json: { style: args.style, parameters } }) };
  },

  /** Create a dubbing project, upload the video (transcribed on upload), dub it. */
  async dub_video(kit, tool, args) {
    const file = await kit.file(tool, args); // fails before anything is created
    const timeoutMs = tool.http.timeout_ms ?? 600_000;
    const create = new FormData();
    create.append('title', String(args.title ?? `Dub of ${file.filename} into ${args.target_language}`));
    const project = await kit.client.request('POST', '/video-dubbing/projects', { form: create });
    const id = project?.id;
    if (!id) throw new ToolError('The API did not return a dubbing project id.');
    try {
      const upload = new FormData();
      upload.append('file', file.blob, file.filename);
      await kit.client.request('POST', `/video-dubbing/projects/${enc(id)}/upload`, { form: upload, timeoutMs });
      const dub = new FormData();
      dub.append('target_language', String(args.target_language));
      if (args.voice_id) dub.append('voice_id', String(args.voice_id));
      const done = await kit.client.request('POST', `/video-dubbing/projects/${enc(id)}/dub`, { form: dub, timeoutMs });
      const status = normaliseJob('dubbing', id, stripInlineData(done), kit.client.origin);
      return { data: done, extra: { download_links: status.links, links_help: LINK_HELP } };
    } catch (err) {
      if (err instanceof APIError) {
        throw new APIError(`${err.message} (dubbing project ${id} was created; see get_job kind dubbing)`, err.status, err.body, err.retryAfter);
      }
      throw err;
    }
  },

  /** An image tool on a generation, or on a file uploaded as an asset first. */
  async edit_image(kit, tool, args) {
    const hasFile = !!(args.file_url || args.file_path);
    if (!!args.generation_id === hasFile) throw new ToolError('Pass exactly one of generation_id, file_url or file_path.');
    const body: Args = { tool: args.tool };
    const extra: Envelope = {};
    if (hasFile) {
      const file = await kit.file(tool, args);
      const form = new FormData();
      form.append('file', file.blob, file.filename);
      const asset = await kit.client.request('POST', '/assets/upload', { form, timeoutMs: 300_000 });
      if (!asset?.id) throw new ToolError('The API did not return an asset id for the uploaded image.');
      body.asset_id = asset.id;
      extra.uploaded_asset_id = asset.id;
    } else {
      body.generation_id = args.generation_id;
    }
    if (args.parameters) body.parameters = args.parameters;
    return { data: await kit.client.request('POST', tool.http.path, { json: body }), extra };
  },

  async job_get(kit, _tool, args) {
    const { kind, id } = jobArgs(args);
    return { data: await kit.job(kind, id) };
  },

  async job_wait(kit, _tool, args) {
    const { kind, id } = jobArgs(args);
    const timeoutSeconds = Math.min(Math.max(1, Number(args.timeout_seconds ?? WAIT_DEFAULT_SECONDS)), WAIT_MAX_SECONDS);
    const r = await waitForJob(() => kit.job(kind, id), { timeoutSeconds, sleep: kit.sleep, now: kit.now });
    const extra: Envelope = { timed_out: r.timed_out, polls: r.polls, waited_seconds: r.waited_seconds };
    if (r.timed_out) {
      extra.next_step = `The job is still running (status ${r.job.status}). It keeps running: call wait_for_job again to keep waiting.`;
    } else if (r.job.state === 'completed') {
      extra.next_step = 'Finished. The links are in result.links (or call get_download_link).';
    }
    return { data: r.job, extra };
  },

  async download_link(kit, _tool, args) {
    const byUrl = !!args.url;
    if (byUrl && (args.kind || args.job_id)) throw new ToolError('Pass either url, or kind and job_id, not both.');
    if (!byUrl && !args.kind) throw new ToolError('Pass url, or kind and job_id.');
    let links: Json[] = [];
    let omitted: Json[] = [];
    const data: Args = {};
    if (byUrl) {
      const c = classifyLink(String(args.url), kit.client.origin);
      if ('reason' in c) omitted = [{ field: 'url', reason: c.reason }];
      else links = [{ field: 'url', url: c.url, type: c.type, requires_api_key: c.type === 'api' }];
    } else {
      const { kind, id } = jobArgs(args);
      const job = await kit.job(kind, id);
      data.job = { kind, id, status: job.status, state: job.state, error: job.error };
      links = job.links;
      omitted = job.omitted_links ?? [];
      if (job.state === 'running' && !links.length) {
        data.next_step = 'The job has not finished yet: call wait_for_job first.';
      } else if (job.state === 'failed') {
        data.next_step = 'The job failed; there is nothing to download.';
      }
    }
    if (args.check) {
      for (const link of links) {
        link.check = link.type === 'storage' ? await kit.checkLink(link.url) : { skipped: 'api links need the API key; not checked' };
      }
    }
    data.links = links;
    if (omitted.length) data.omitted_links = omitted;
    data.how_to = LINK_HELP;
    return { data };
  },
};
