// Tool groups: parsing (env / flag / header values), the toolkit filter,
// and auto-detection from the key's permissions (one probe per resource).
import { describe, expect, it } from 'vitest';

import { loadSpec } from '../src/core.js';
import {
  DetectionCache,
  GROUPS,
  ToolsetError,
  detectToolsets,
  parseToolsets,
  toolsetsFromArgv,
} from '../src/toolsets.js';
import { clientFor, kit, routedApi } from './helpers.js';

const names = (k: { tools: { name: string }[] }) => k.tools.map((t) => t.name);

/** Probe answers: allowed (200), denied (403) or broken (500). */
function probes(agents: number, meet: number, media: number) {
  const reply = (status: number, body: unknown) => (status === 200 ? body : [status, { detail: 'nope' }]);
  return {
    'GET /agents': reply(agents, { items: [], total: 0 }),
    'GET /meet/categories': reply(meet, []),
    'GET /credits/balance': reply(media, { total_available: 5 }),
  };
}

describe('parseToolsets', () => {
  it('reads comma lists, all and auto; always adds jobs', () => {
    expect(parseToolsets('agents,music')).toEqual(['agents', 'music', 'jobs']);
    expect(parseToolsets(' Music , agents ')).toEqual(['agents', 'music', 'jobs']);
    expect(parseToolsets('all')).toEqual([...GROUPS]);
    expect(parseToolsets('auto')).toBe('auto');
    expect(parseToolsets('')).toBe('auto');
    expect(parseToolsets(undefined)).toBe('auto');
    expect(parseToolsets('jobs')).toEqual(['jobs']);
  });

  it('rejects unknown names and auto mixed with names', () => {
    expect(() => parseToolsets('agents,podcasts')).toThrow(ToolsetError);
    expect(() => parseToolsets('agents,podcasts')).toThrow(/podcasts/);
    expect(() => parseToolsets('auto,music')).toThrow(/auto/);
  });

  it('reads the --toolsets flag in both forms', () => {
    expect(toolsetsFromArgv(['--toolsets', 'music'])).toBe('music');
    expect(toolsetsFromArgv(['--toolsets=video,image'])).toBe('video,image');
    expect(toolsetsFromArgv(['--other'])).toBeUndefined();
    expect(() => toolsetsFromArgv(['--toolsets'])).toThrow(/needs a value/);
  });
});

describe('Toolkit groups', () => {
  it('serves every group by default (library use)', () => {
    expect(names(kit(routedApi()))).toEqual(loadSpec().tools.map((t) => t.name));
  });

  it('serves only the chosen groups, plus jobs', async () => {
    const toolkit = kit(routedApi(), { toolsets: ['music'] });
    expect(toolkit.groups).toEqual(['music', 'jobs']);
    expect(names(toolkit)).toEqual(['generate_music', 'create_song', 'list_songs', 'get_song', 'get_job', 'wait_for_job', 'get_download_link', 'credit_balance']);
    expect([...toolkit.prompts.keys()]).toEqual(['make_jingle', 'background_music']);
    expect(toolkit.resources.map((r) => r.name)).toEqual(['song']);
    expect(toolkit.instructions()).toContain('Enabled tool groups: music, jobs.');
    const r = await toolkit.call('list_agents', {});
    expect(r.isError).toBe(true);
    expect(r.payload.error.message).toMatch(/agents group, which is not enabled/);
  });

  it('shares dubbing between voice and video', () => {
    expect(names(kit(routedApi(), { toolsets: ['video'] }))).toContain('dub_video');
    expect(names(kit(routedApi(), { toolsets: ['voice'] }))).toContain('dub_video');
    expect(names(kit(routedApi(), { toolsets: ['image'] }))).not.toContain('dub_video');
  });

  it('refuses unknown group names', () => {
    expect(() => kit(routedApi(), { toolsets: ['agents', 'nope'] })).toThrow(/nope/);
  });
});

describe('auto-detection', () => {
  it('enables the groups whose permission probe succeeds', async () => {
    const api = routedApi(probes(200, 403, 200));
    const d = await detectToolsets(clientFor(api));
    expect(d.resources).toEqual({ agents: 'allowed', meet: 'denied', media: 'allowed' });
    expect(d.groups).toEqual(['agents', 'voice', 'music', 'video', 'image', 'jobs']);
    expect(d.fallback).toBe(false);
    expect(new Set(api.seen())).toEqual(new Set(['GET /agents', 'GET /meet/categories', 'GET /credits/balance']));
    expect(api.calls.find((c) => c.path === '/agents')!.url.searchParams.get('limit')).toBe('1');
    expect(api.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('treats any non-403 answer below 500 as allowed (the permission check passed)', async () => {
    const d = await detectToolsets(clientFor(routedApi({ 'GET /agents': [404, {}], 'GET /meet/categories': [403, {}], 'GET /credits/balance': [403, {}] })));
    expect(d.groups).toEqual(['agents', 'jobs']);
  });

  it('a media-only key gets the media groups and jobs', async () => {
    const d = await detectToolsets(clientFor(routedApi(probes(403, 403, 200))));
    expect(d.groups).toEqual(['voice', 'music', 'video', 'image', 'jobs']);
  });

  it('falls back to agents + jobs when nothing is known (API down, bad key)', async () => {
    const d = await detectToolsets(clientFor(routedApi(probes(500, 500, 500))));
    expect(d.fallback).toBe(true);
    expect(d.groups).toEqual(['agents', 'jobs']);
    const unauthorised = await detectToolsets(clientFor(routedApi({ 'GET /agents': [401, {}], 'GET /meet/categories': [401, {}], 'GET /credits/balance': [401, {}] })));
    expect(unauthorised.groups).toEqual(['agents', 'jobs']);
  });

  it('does not retry probes', async () => {
    const api = routedApi(probes(500, 403, 403));
    await detectToolsets(clientFor(api));
    expect(api.seen().filter((s) => s === 'GET /agents')).toHaveLength(1);
  });

  it('a toolkit in auto mode detects once, on first use', async () => {
    const api = routedApi({ ...probes(403, 200, 403), 'GET /meet/meets': [] });
    const toolkit = kit(api, { toolsets: 'auto' });
    expect(api.calls).toEqual([]);
    const r = await toolkit.call('list_meets', {});
    expect(r.isError).toBe(false);
    expect(toolkit.groups).toEqual(['meet', 'jobs']);
    expect(toolkit.selection.mode).toBe('auto');
    await toolkit.ready();
    expect(api.seen().filter((s) => s === 'GET /meet/categories')).toHaveLength(1);
  });

  it('caches detections per key', async () => {
    let now = 0;
    const cache = new DetectionCache(60_000, 10, () => now);
    let runs = 0;
    const detect = async () => {
      runs++;
      return { groups: ['agents', 'jobs'] as any, resources: {} as any, fallback: false };
    };
    await cache.get('k1', detect);
    await cache.get('k1', detect);
    expect(runs).toBe(1);
    await cache.get('k2', detect);
    expect(runs).toBe(2);
    now = 61_000;
    await cache.get('k1', detect);
    expect(runs).toBe(3);
  });
});
