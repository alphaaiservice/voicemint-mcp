/**
 * The tool catalogue, run against the VoiceMint public API.
 *
 * Independent of the MCP transport (stdio and Streamable HTTP share it): the
 * tool / resource / prompt definitions come from `catalogue.json`, every tool
 * is one API call (`update_agent`: a read then a draft save), and tools whose
 * `risk` is `confirm` go through a preview + `confirm_token` step first.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { ApiError as APIError, VoiceMintError, type VoiceMintClient } from './client.js';

export const ALLOW_UNCONFIRMED_ENV = 'VOICEMINT_MCP_ALLOW_UNCONFIRMED';
const LOCAL_ARGS = new Set(['confirm_token', 'show_full_numbers', 'idempotency_key']);
const PLACEHOLDER = /\{(\w+)\}/g;
const PROMPT_ARG = /\{\{(\w+)\}\}/g;
const PHONEISH = /^\+?[\d\s().-]{6,}$/;

export type Json = any;
export type Args = Record<string, Json>;

export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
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
  };
  preview?: string;
  untrusted?: boolean;
  mask_phones?: boolean;
  result_note?: string;
  input_schema: { type: 'object'; properties: Record<string, any>; required?: string[]; [k: string]: Json };
}

export interface ResourceSpec {
  uri_template: string;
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
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
  template: string;
}

export interface McpSpec {
  spec_version: number;
  server: { name: string; instructions?: string };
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
  /** Shared token store; a private one (random secret) by default. */
  confirm?: ConfirmStore;
  /** Who tokens are bound to (the HTTP server passes a hash of the API key). */
  subject?: string;
  /** Skip previews (also `VOICEMINT_MCP_ALLOW_UNCONFIRMED=1`). Unsafe. */
  allowUnconfirmed?: boolean;
}

export type Envelope = Record<string, Json>;

/** Runs the catalogue's tools, resources and prompts for one API key. */
export class Toolkit {
  readonly spec: McpSpec;
  readonly tools: ToolSpec[];
  readonly byName: Map<string, ToolSpec>;
  readonly resources: ResourceSpec[];
  readonly prompts: Map<string, PromptSpec>;
  readonly ttl: number;
  readonly allowUnconfirmed: boolean;
  readonly confirm: ConfirmStore;
  private readonly subject: string;
  private readonly phoneKeys: Set<string>;

  constructor(
    readonly client: VoiceMintClient,
    options: ToolkitOptions = {},
  ) {
    this.spec = options.spec ?? loadSpec();
    this.tools = [...this.spec.tools];
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
    this.resources = [...(this.spec.resources ?? [])];
    this.prompts = new Map((this.spec.prompts ?? []).map((p) => [p.name, p]));
    this.confirm = options.confirm ?? new ConfirmStore(undefined, this.spec.confirm_ttl_seconds ?? 300);
    this.ttl = this.confirm.ttl;
    this.subject = options.subject ?? '';
    this.phoneKeys = new Set((this.spec.phone_keys ?? []).map((k) => k.toLowerCase()));
    this.allowUnconfirmed = options.allowUnconfirmed ?? envFlag(ALLOW_UNCONFIRMED_ENV);
  }

  // -- catalogue -------------------------------------------------------------

  tool(name: string): ToolSpec {
    const tool = this.byName.get(name);
    if (!tool) throw new ToolError(`Unknown tool '${name}'`);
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
      const tool = this.tool(name);
      const args = this.checkArgs(tool, { ...(argumentsIn ?? {}) });
      if (this.needsConfirmation(tool, args) && !this.allowUnconfirmed) {
        const token = args.confirm_token;
        if (!token) return { payload: await this.confirmationRequest(tool, args), isError: false };
        this.verifyToken(name, args, token);
      }
      return { payload: await this.execute(tool, args), isError: false };
    } catch (err) {
      if (err instanceof ToolError) return { payload: { error: { type: 'tool_error', message: err.message } }, isError: true };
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
    return builder(this, { ...args });
  }

  async execute(tool: ToolSpec, args: Args): Promise<Envelope> {
    const http = tool.http;
    const path = renderPath(http.path, args);
    let params: Record<string, Json> | undefined;
    for (const k of http.query ?? []) {
      if (args[k] !== undefined && args[k] !== null) (params ??= {})[k] = args[k];
    }
    let body: Args | undefined;
    if (http.body) {
      body = {};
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
      });
    }
    if (tool.mask_phones && !args.show_full_numbers) data = maskPhones(data, this.phoneKeys);
    const envelope: Envelope = {};
    if (tool.untrusted) envelope.untrusted_content_warning = this.spec.untrusted_note;
    if (tool.result_note) envelope.note = tool.result_note;
    if (idem) envelope.idempotency_key = idem;
    envelope.result = data ?? null;
    return envelope;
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
    let data: Json = resource.requests.length === 1 ? results[resource.requests[0]!.key] : results;
    if (resource.mask_phones) data = maskPhones(data, this.phoneKeys);
    const envelope: Envelope = {};
    if (resource.untrusted) envelope.untrusted_content_warning = this.spec.untrusted_note;
    envelope.result = data;
    return JSON.stringify(envelope, null, 2);
  }

  // -- prompts ---------------------------------------------------------------

  renderPrompt(name: string, args: Record<string, string | undefined> = {}): string {
    const prompt = this.prompts.get(name);
    if (!prompt) throw new ToolError(`Unknown prompt '${name}'`);
    for (const arg of prompt.arguments ?? []) {
      if (arg.required && !args[arg.name]) throw new ToolError(`${name}: missing required argument ${arg.name}`);
    }
    return prompt.template.replace(PROMPT_ARG, (_, key: string) => (args[key] ? String(args[key]) : '(not given)'));
  }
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

const PREVIEWS: Record<string, PreviewBuilder> = {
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
