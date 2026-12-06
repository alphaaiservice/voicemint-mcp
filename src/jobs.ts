/**
 * Background jobs (the always-on `jobs` group): one status shape for every
 * kind of VoiceMint job, waiting with backoff, and download links.
 *
 * Kinds and the endpoints they read (the ones the official SDKs wrap):
 *
 *   generation   GET /generate/{id}/status              video and image
 *   music        GET /music-generation/jobs/{id}        generate_music
 *   song         GET /music/songs/{id} (+ /jobs/{job})  create_song (job_id = song id)
 *   translation  GET /translation/job/{id}/status (+ /result when completed)
 *   isolation    GET /audio-processing/jobs/{id}
 *   dubbing      GET /video-dubbing/projects/{id}
 *
 * Results are links, never file bytes: signed storage URLs (no key needed;
 * the server never sends the key to them) and API paths (the user's own key
 * needed, which this server never reveals).
 */
import type { VoiceMintClient } from './client.js';

export const JOB_KINDS = ['generation', 'music', 'song', 'translation', 'isolation', 'dubbing'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

const DONE = new Set(['completed', 'complete', 'succeeded', 'success', 'done']);
const FAILED = new Set(['failed', 'error', 'cancelled', 'canceled']);
const API_PREFIX = '/api/v1/';

export const WAIT_DEFAULT_SECONDS = 55;
export const WAIT_MAX_SECONDS = 300;
export const WAIT_FIRST_DELAY_MS = 2_000;
export const WAIT_MAX_DELAY_MS = 15_000;
const BACKOFF = 1.5;

export type State = 'running' | 'completed' | 'failed';

export interface Link {
  /** Where in the job record the link was found, e.g. `result.audio_url`. */
  field: string;
  url: string;
  /** storage: a (signed) file link, opens without a key. api: needs the user's API key. */
  type: 'storage' | 'api';
  requires_api_key: boolean;
}

export interface JobStatus {
  kind: JobKind;
  id: string;
  status: string;
  state: State;
  progress: number | null;
  error: string | null;
  links: Link[];
  omitted_links?: { field: string; reason: string }[];
  record: any;
}

const enc = (v: unknown) => encodeURIComponent(String(v));

export function stateOf(status: string): State {
  const s = status.toLowerCase();
  if (DONE.has(s)) return 'completed';
  if (FAILED.has(s)) return 'failed';
  return 'running';
}

function statusText(record: any): string {
  return record && typeof record === 'object' && record.status != null ? String(record.status).toLowerCase() : '';
}

/** Read one job's record from the API (plus the extra reads some kinds need). */
export async function fetchJob(client: VoiceMintClient, kind: JobKind, id: string): Promise<any> {
  const get = (path: string) => client.request('GET', path);
  switch (kind) {
    case 'generation':
      return get(`/generate/${enc(id)}/status`);
    case 'music':
      return get(`/music-generation/jobs/${enc(id)}`);
    case 'song': {
      let song = await get(`/music/songs/${enc(id)}`);
      const jobId = song?.music_job_id;
      if (jobId && stateOf(statusText(song)) === 'running') {
        // Polling the render job is what moves a finished render onto the song.
        const job = await get(`/music/songs/${enc(id)}/jobs/${enc(jobId)}`);
        const jobState = stateOf(statusText(job));
        if (jobState === 'completed') song = await get(`/music/songs/${enc(id)}`);
        if (jobState !== 'running' && stateOf(statusText(song)) === 'running') {
          song = { ...song, status: statusText(job), audio_url: song?.audio_url ?? job?.audio_url ?? null };
        }
      }
      return song;
    }
    case 'translation': {
      const status = await get(`/translation/job/${enc(id)}/status`);
      if (stateOf(statusText(status)) !== 'completed') return status;
      const result = await get(`/translation/job/${enc(id)}/result`);
      return { ...status, result };
    }
    case 'isolation':
      return get(`/audio-processing/jobs/${enc(id)}`);
    case 'dubbing':
      return get(`/video-dubbing/projects/${enc(id)}`);
  }
}

/** Classify one URL from a result: a storage link, an API link, or unusable (reason). */
export function classifyLink(url: string, apiOrigin: string): { type: 'storage' | 'api'; url: string } | { reason: string } {
  if (url.startsWith('data:')) return { reason: 'inline file data; not returned (ask for a stored copy instead)' };
  if (url.startsWith(API_PREFIX)) return { type: 'api', url: `${apiOrigin}${url}` };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { reason: 'not a URL' };
  }
  if (parsed.origin === apiOrigin) return { type: 'api', url: parsed.href };
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return { type: 'storage', url: parsed.href };
  return { reason: `unsupported scheme ${parsed.protocol}` };
}

const URL_KEY = /(^|_)url$|Url$/;

/** Every link-like string under a `*_url` / `*Url` key of `record`. */
export function extractLinks(
  record: any,
  apiOrigin: string,
): { links: Link[]; omitted: { field: string; reason: string }[] } {
  const links: Link[] = [];
  const omitted: { field: string; reason: string }[] = [];
  const seen = new Set<string>();
  const walk = (node: any, path: string, depth: number) => {
    if (depth > 6 || !node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      const field = path ? `${path}.${k}` : k;
      if (typeof v === 'string' && URL_KEY.test(k) && v) {
        const c = classifyLink(v, apiOrigin);
        if ('reason' in c) omitted.push({ field, reason: c.reason });
        else if (!seen.has(c.url)) {
          seen.add(c.url);
          links.push({ field, url: c.url, type: c.type, requires_api_key: c.type === 'api' });
        }
      } else if (v && typeof v === 'object') {
        walk(v, Array.isArray(node) ? `${path}[${k}]` : field, depth + 1);
      }
    }
  };
  walk(record, '', 0);
  return { links, omitted };
}

function num(v: any): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** One status shape for every kind. */
export function normaliseJob(kind: JobKind, id: string, record: any, apiOrigin: string): JobStatus {
  const status = statusText(record) || 'unknown';
  const state = stateOf(status);
  const { links, omitted } = extractLinks(record, apiOrigin);
  if (kind === 'dubbing' && record?.dubbed_tracks && typeof record.dubbed_tracks === 'object') {
    for (const lang of Object.keys(record.dubbed_tracks)) {
      const url = `${apiOrigin}${API_PREFIX}video-dubbing/projects/${enc(id)}/download/${enc(lang)}`;
      if (!links.some((l) => l.url === url)) {
        links.push({ field: `download.${lang}`, url, type: 'api', requires_api_key: true });
      }
    }
  }
  const error = record?.error ?? record?.error_message ?? (state === 'failed' ? record?.message : null) ?? null;
  const out: JobStatus = {
    kind,
    id,
    status,
    state,
    progress: num(record?.progress),
    error: error == null ? null : typeof error === 'string' ? error : JSON.stringify(error),
    links: state === 'completed' || kind === 'song' || kind === 'dubbing' ? links : [],
    record,
  };
  if (omitted.length) out.omitted_links = omitted;
  return out;
}

export interface WaitOptions {
  timeoutSeconds: number;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Poll until the job completes or fails, first after 2 s, then 1.5x longer
 * each time (at most 15 s apart), giving up after `timeoutSeconds` (the job
 * keeps running). Counts slept time as well as the clock, so a faked sleep
 * ends too.
 */
export async function waitForJob(
  read: () => Promise<JobStatus>,
  options: WaitOptions,
): Promise<{ job: JobStatus; timed_out: boolean; polls: number; waited_seconds: number }> {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = Math.max(0, options.timeoutSeconds) * 1000;
  const deadline = now() + timeoutMs;
  let delay = WAIT_FIRST_DELAY_MS;
  let waited = 0;
  let polls = 0;
  for (;;) {
    const job = await read();
    polls++;
    if (job.state !== 'running') return { job, timed_out: false, polls, waited_seconds: waited / 1000 };
    if (waited + delay > timeoutMs || now() + delay > deadline) {
      return { job, timed_out: true, polls, waited_seconds: waited / 1000 };
    }
    await options.sleep(delay);
    waited += delay;
    delay = Math.min(delay * BACKOFF, WAIT_MAX_DELAY_MS);
  }
}
