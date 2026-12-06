/**
 * Input files for Voice Lab, image and dubbing tools. A tool takes either
 *
 * - `file_url`: a public https URL. The server downloads it WITHOUT the API
 *   key (no headers of ours), refuses redirects, private / loopback /
 *   link-local addresses and anything over the size limit; or
 * - `file_path`: a local file, only for the local (stdio) server and only
 *   for media file types (audio, video, image). The hosted server refuses it.
 *
 * Results are never file bytes: see jobs.ts for download links.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, extname } from 'node:path';

import { VoiceMintError, type FetchLike } from './client.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const LOCAL_FILES_ENV = 'VOICEMINT_MCP_LOCAL_FILES';
const FETCH_TIMEOUT_MS = 60_000;

export const MEDIA_EXTENSIONS = new Set([
  '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.webm', '.aac', '.opus',
  '.mp4', '.mov', '.mkv', '.avi', '.m4v',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);

const MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.webm': 'audio/webm', '.aac': 'audio/aac', '.opus': 'audio/opus', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.m4v': 'video/mp4', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
};

/** A file argument could not be used (bad URL, blocked address, too big ...). */
export class FileSourceError extends VoiceMintError {}

export type Lookup = (hostname: string) => Promise<string[]>;

export interface FileSourceOptions {
  /** Allow `file_path` (stdio only). */
  allowLocalFiles: boolean;
  /** fetch for `file_url` downloads (never given the API key). */
  fetch?: FetchLike;
  /** DNS resolution, for the private-address check (tests). */
  lookup?: Lookup;
  maxBytes?: number;
}

export interface LoadedFile {
  blob: Blob;
  filename: string;
  size: number;
  source: string;
}

const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

function ipv4Private(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/** Loopback, private, link-local, CGNAT, multicast and unspecified addresses. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ipv4Private(ip);
  if (kind !== 6) return true;
  const v6 = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped) return ipv4Private(mapped[1]!);
  return (
    v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') ||
    /^fe[89ab]/.test(v6) || v6.startsWith('ff')
  );
}

/** Describe a file argument for a confirmation preview (nothing is fetched). */
export function describeFile(args: Record<string, any>): string | null {
  if (args.file_url) return `file at ${String(args.file_url)}`;
  if (args.file_path) return `local file ${String(args.file_path)}`;
  return null;
}

function nameFor(raw: string, fallback: string): string {
  const name = basename(raw.split('?')[0]!.split('#')[0]!);
  return name && name !== '/' && extname(name) ? name : fallback;
}

/** Load `file_url` or `file_path` (exactly one) from tool arguments. */
export async function loadFile(
  args: Record<string, any>,
  options: FileSourceOptions,
  fallbackName = 'audio.mp3',
): Promise<LoadedFile> {
  const max = options.maxBytes ?? MAX_FILE_BYTES;
  const hasUrl = !!args.file_url;
  const hasPath = !!args.file_path;
  if (hasUrl === hasPath) throw new FileSourceError('Pass exactly one of file_url or file_path.');
  if (hasPath) return loadPath(String(args.file_path), options, max);
  return loadUrl(String(args.file_url), options, max, fallbackName);
}

async function loadPath(path: string, options: FileSourceOptions, max: number): Promise<LoadedFile> {
  if (!options.allowLocalFiles) {
    throw new FileSourceError(
      'file_path is only available with the local (stdio) server; pass a public https file_url instead.',
    );
  }
  const ext = extname(path).toLowerCase();
  if (!MEDIA_EXTENSIONS.has(ext)) {
    throw new FileSourceError(`file_path must be an audio, video or image file (${[...MEDIA_EXTENSIONS].join(' ')}).`);
  }
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new FileSourceError(`Cannot read ${path}`);
  }
  if (!info.isFile()) throw new FileSourceError(`${path} is not a file`);
  if (info.size > max) throw new FileSourceError(`${path} is larger than ${max} bytes`);
  const data = await readFile(path);
  return {
    blob: new Blob([data], { type: MIME[ext] ?? 'application/octet-stream' }),
    filename: basename(path),
    size: data.length,
    source: `file_path ${path}`,
  };
}

/**
 * Parse `raw` and check it is an https URL on a public address (no
 * credentials, every resolved address public). Used before the server
 * itself fetches a URL it was given.
 */
export async function checkPublicUrl(raw: string, lookup: Lookup = defaultLookup, label = 'file_url'): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FileSourceError(`${label} is not a valid URL`);
  }
  if (url.protocol !== 'https:') throw new FileSourceError(`${label} must be an https URL`);
  if (url.username || url.password) throw new FileSourceError(`${label} must not contain credentials`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : await lookup(host).catch(() => [] as string[]);
  if (!addresses.length) throw new FileSourceError(`Cannot resolve ${host}`);
  if (addresses.some(isPrivateAddress)) {
    throw new FileSourceError(`${label} points to a private or local network address`);
  }
  return url;
}

async function loadUrl(raw: string, options: FileSourceOptions, max: number, fallbackName: string): Promise<LoadedFile> {
  const url = await checkPublicUrl(raw, options.lookup ?? defaultLookup);
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timed out')), FETCH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      // No headers of ours: the API key never goes to a third-party host.
      response = await fetchImpl(url.href, { method: 'GET', redirect: 'manual', signal: controller.signal });
    } catch (err) {
      throw new FileSourceError(`Could not download file_url: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (response.status >= 300 && response.status < 400) {
      throw new FileSourceError('file_url redirects; pass the final URL');
    }
    if (!response.ok) throw new FileSourceError(`Downloading file_url failed: HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > max) throw new FileSourceError(`file_url is larger than ${max} bytes`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          await reader.cancel().catch(() => undefined);
          throw new FileSourceError(`file_url is larger than ${max} bytes`);
        }
        chunks.push(value);
      }
    }
    const type = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim();
    return { blob: new Blob(chunks, { type }), filename: nameFor(url.pathname, fallbackName), size, source: `file_url ${url.href}` };
  } finally {
    clearTimeout(timer);
  }
}
