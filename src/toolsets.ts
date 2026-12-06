/**
 * Tool groups ("toolsets"): which parts of VoiceMint a server exposes.
 *
 * Chosen with `--toolsets agents,music` (stdio), `VOICEMINT_MCP_TOOLSETS`,
 * or the `X-VoiceMint-Toolsets` header (HTTP). `jobs` is always on. The
 * default, `auto`, asks the API which permissions the key has.
 *
 * The API has no "describe this key" endpoint (the key-management routes are
 * closed to keys), so auto-detection makes one cheap read per permission
 * resource, all at once, without retries:
 *
 *   agents  GET /agents?limit=1        -> agents group
 *   meet    GET /meet/categories       -> meet group
 *   media   GET /credits/balance       -> voice, music, video, image groups
 *
 * The API checks a key's permission before routing, so 403 means "not
 * allowed" and any other answer below 500 (200, 404 ...) means "allowed".
 * 401, 429, 5xx and network errors say nothing; when no resource is known to
 * be allowed and one is unknown, the server falls back to `agents` (+ jobs).
 */
import { ApiError, VoiceMintError, type VoiceMintClient } from './client.js';

export const TOOLSETS_ENV = 'VOICEMINT_MCP_TOOLSETS';
export const TOOLSETS_HEADER = 'x-voicemint-toolsets';

export const GROUPS = ['agents', 'voice', 'music', 'video', 'image', 'meet', 'jobs'] as const;
export type Group = (typeof GROUPS)[number];
export type ToolsetChoice = Group[] | 'auto';

/** Which API permission resource each group needs. */
export const GROUP_RESOURCE: Record<Group, 'agents' | 'meet' | 'media' | null> = {
  agents: 'agents',
  voice: 'media',
  music: 'media',
  video: 'media',
  image: 'media',
  meet: 'meet',
  jobs: null,
};

export const FALLBACK_GROUPS: Group[] = ['agents', 'jobs'];
const PROBE_TIMEOUT_MS = 5_000;

const PROBES: { resource: 'agents' | 'meet' | 'media'; path: string; params?: Record<string, number> }[] = [
  { resource: 'agents', path: '/agents', params: { limit: 1 } },
  { resource: 'meet', path: '/meet/categories' },
  { resource: 'media', path: '/credits/balance' },
];

export class ToolsetError extends VoiceMintError {}

/**
 * Parse a comma list (`agents,music`, `all`, `auto`, empty = auto).
 * Unknown names throw. `jobs` is always added.
 */
export function parseToolsets(text: string | undefined | null): ToolsetChoice {
  const names = String(text ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!names.length || (names.length === 1 && names[0] === 'auto')) return 'auto';
  if (names.includes('auto')) throw new ToolsetError("'auto' cannot be combined with other toolsets");
  if (names.includes('all')) return [...GROUPS];
  const unknown = names.filter((n) => !(GROUPS as readonly string[]).includes(n));
  if (unknown.length) {
    throw new ToolsetError(`Unknown toolset(s) ${unknown.join(', ')}. Choose from ${GROUPS.join(', ')}, all or auto.`);
  }
  return normalise(names as Group[]);
}

/** Sorted in catalogue order, de-duplicated, with `jobs`. */
export function normalise(groups: Iterable<string>): Group[] {
  const set = new Set<string>([...groups, 'jobs']);
  return GROUPS.filter((g) => set.has(g));
}

/** The `--toolsets` value from argv (`--toolsets a,b` or `--toolsets=a,b`), if any. */
export function toolsetsFromArgv(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--toolsets') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new ToolsetError('--toolsets needs a value, e.g. --toolsets agents,music');
      return value;
    }
    if (arg.startsWith('--toolsets=')) return arg.slice('--toolsets='.length);
  }
  return undefined;
}

export interface Detection {
  groups: Group[];
  /** Per permission resource: allowed, denied or unknown (probe failed). */
  resources: Record<'agents' | 'meet' | 'media', 'allowed' | 'denied' | 'unknown'>;
  fallback: boolean;
}

/** Probe the key's permissions (three GETs in parallel, no retries). */
export async function detectToolsets(client: VoiceMintClient): Promise<Detection> {
  const results = await Promise.all(
    PROBES.map(async (probe) => {
      try {
        await client.request('GET', probe.path, {
          ...(probe.params ? { params: probe.params } : {}),
          maxRetries: 0,
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        return [probe.resource, 'allowed'] as const;
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 403) return [probe.resource, 'denied'] as const;
          if (err.status !== 401 && err.status !== 429 && err.status < 500) return [probe.resource, 'allowed'] as const;
        }
        return [probe.resource, 'unknown'] as const;
      }
    }),
  );
  const resources = Object.fromEntries(results) as Detection['resources'];
  const groups = GROUPS.filter((g) => {
    const res = GROUP_RESOURCE[g];
    return res === null || resources[res] === 'allowed';
  });
  const anyUnknown = Object.values(resources).includes('unknown');
  if (groups.length === 1 && anyUnknown) return { groups: [...FALLBACK_GROUPS], resources, fallback: true };
  return { groups, resources, fallback: false };
}

/**
 * Detections per key for the HTTP server (every request is a fresh server):
 * results live `ttlMs`, failures that fell back are kept for a minute only.
 */
export class DetectionCache {
  private readonly entries = new Map<string, { at: number; value: Promise<Detection> }>();

  constructor(
    readonly ttlMs = 5 * 60_000,
    private readonly maxEntries = 1000,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  get(subject: string, detect: () => Promise<Detection>): Promise<Detection> {
    const now = this.clock();
    const hit = this.entries.get(subject);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    const value = detect().then(
      (d) => {
        if (d.fallback) {
          const entry = this.entries.get(subject);
          if (entry) entry.at = this.clock() - this.ttlMs + 60_000;
        }
        return d;
      },
      (err) => {
        this.entries.delete(subject);
        throw err;
      },
    );
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(subject, { at: now, value });
    return value;
  }
}
