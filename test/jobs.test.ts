// The always-on jobs group: one status shape per job kind, waiting with
// backoff and a timeout, and download links (signed storage links are
// checked without the API key; API links are never fetched).
import { describe, expect, it } from 'vitest';

import { classifyLink } from '../src/jobs.js';
import { KEY, externalWeb, kit, publicDns, routedApi, type Api } from './helpers.js';

const API_ORIGIN = 'https://api.example.test';
const SIGNED = 'https://storage.googleapis.com/vm-media/music/m1.wav?X-Goog-Signature=abc&X-Goog-Expires=3600';

/** A toolkit whose sleep is recorded and takes no time. */
function timedKit(api: Api, extra: Record<string, unknown> = {}) {
  const slept: number[] = [];
  const toolkit = kit(api, {
    sleep: async (ms: number) => {
      slept.push(ms);
    },
    now: () => 0,
    ...extra,
  });
  return { toolkit, slept };
}

describe('get_job', () => {
  it.each([
    ['generation', 'g1', 'GET /generate/g1/status', { status: 'completed', progress: 100, output_url: SIGNED }],
    ['music', 'm1', 'GET /music-generation/jobs/m1', { id: 'm1', status: 'completed', result: { audio_url: SIGNED } }],
    ['isolation', 'i1', 'GET /audio-processing/jobs/i1', { jobId: 'i1', status: 'completed', result: { tracks: [{ id: 't1', gcsUrl: SIGNED }] } }],
    ['dubbing', 'p1', 'GET /video-dubbing/projects/p1', { id: 'p1', status: 'completed', dubbed_tracks: { hi: { audio_url: SIGNED } } }],
  ] as const)('%s reads %s', async (kind, id, route, record) => {
    const api = routedApi({ [route]: record });
    const { payload, isError } = await kit(api).call('get_job', { kind, job_id: id });
    expect(isError, JSON.stringify(payload)).toBe(false);
    expect(api.seen()).toEqual([route]);
    expect(payload.result).toMatchObject({ kind, id, status: 'completed', state: 'completed' });
    expect(payload.result.links[0]).toMatchObject({ url: SIGNED, type: 'storage', requires_api_key: false });
    expect(payload.untrusted_content_warning).toBeTruthy();
  });

  it('translation reads the result once completed', async () => {
    const api = routedApi({
      'GET /translation/job/t1/status': { job_id: 't1', status: 'completed', progress: 100 },
      'GET /translation/job/t1/result': { translated_text: 'namaste', translated_audio_url: SIGNED },
    });
    const { payload } = await kit(api).call('get_job', { kind: 'translation', job_id: 't1' });
    expect(api.seen()).toEqual(['GET /translation/job/t1/status', 'GET /translation/job/t1/result']);
    expect(payload.result.links).toEqual([{ field: 'result.translated_audio_url', url: SIGNED, type: 'storage', requires_api_key: false }]);
  });

  it('song polls the render job, which moves the audio onto the song', async () => {
    let rendered = false;
    const api = routedApi({
      'GET /music/songs/42': () => (rendered ? { id: 42, status: 'completed', audio_url: SIGNED } : { id: 42, status: 'generating_music', music_job_id: 'sj1' }),
      'GET /music/songs/42/jobs/sj1': () => {
        rendered = true;
        return { status: 'completed', audio_url: SIGNED };
      },
    });
    const { payload } = await kit(api).call('get_job', { kind: 'song', job_id: 42 });
    expect(api.seen()).toEqual(['GET /music/songs/42', 'GET /music/songs/42/jobs/sj1', 'GET /music/songs/42']);
    expect(payload.result.state).toBe('completed');
    expect(payload.result.links[0].url).toBe(SIGNED);
  });

  it('reports failures with their error and no links', async () => {
    const api = routedApi({ 'GET /music-generation/jobs/m2': { id: 'm2', status: 'failed', error: 'Music generation failed. Your credits were refunded.' } });
    const { payload } = await kit(api).call('get_job', { kind: 'music', job_id: 'm2' });
    expect(payload.result).toMatchObject({ state: 'failed', error: 'Music generation failed. Your credits were refunded.', links: [] });
  });

  it('refuses unknown kinds without calling the API', async () => {
    const api = routedApi();
    const r = await kit(api).call('get_job', { kind: 'podcast', job_id: 'x' });
    expect(r.isError).toBe(true);
    expect(api.calls).toEqual([]);
  });
});

describe('wait_for_job', () => {
  it('polls with backoff (2 s, x1.5, at most 15 s) until it completes', async () => {
    let n = 0;
    const api = routedApi({
      'GET /generate/g1/status': () => (++n < 6 ? { status: 'processing', progress: n * 10 } : { status: 'completed', output_url: SIGNED }),
    });
    const { toolkit, slept } = timedKit(api);
    const { payload, isError } = await toolkit.call('wait_for_job', { kind: 'generation', job_id: 'g1', timeout_seconds: 120 });
    expect(isError).toBe(false);
    expect(slept).toEqual([2000, 3000, 4500, 6750, 10125]);
    expect(payload.timed_out).toBe(false);
    expect(payload.polls).toBe(6);
    expect(payload.result.state).toBe('completed');
    expect(payload.next_step).toMatch(/links/);
  });

  it('caps the delay at 15 s', async () => {
    let n = 0;
    const api = routedApi({ 'GET /generate/g1/status': () => (++n < 9 ? { status: 'processing' } : { status: 'completed' }) });
    const { toolkit, slept } = timedKit(api);
    await toolkit.call('wait_for_job', { kind: 'generation', job_id: 'g1', timeout_seconds: 300 });
    expect(Math.max(...slept)).toBe(15000);
    expect(slept.at(-1)).toBe(15000);
  });

  it('gives up after timeout_seconds, says the job keeps running, and is not an error', async () => {
    const api = routedApi({ 'GET /music-generation/jobs/m1': { id: 'm1', status: 'running' } });
    const { toolkit, slept } = timedKit(api);
    const { payload, isError } = await toolkit.call('wait_for_job', { kind: 'music', job_id: 'm1', timeout_seconds: 10 });
    expect(isError).toBe(false);
    expect(payload.timed_out).toBe(true);
    expect(slept).toEqual([2000, 3000, 4500]);
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
    expect(payload.next_step).toMatch(/still running.*wait_for_job again/);
  });

  it('stops at once on failure', async () => {
    const api = routedApi({ 'GET /translation/job/t1/status': { job_id: 't1', status: 'failed', error: 'bad audio' } });
    const { toolkit, slept } = timedKit(api);
    const { payload } = await toolkit.call('wait_for_job', { kind: 'translation', job_id: 't1' });
    expect(slept).toEqual([]);
    expect(payload.result).toMatchObject({ state: 'failed', error: 'bad audio' });
  });

  it('clamps timeout_seconds to the schema maximum', async () => {
    const api = routedApi({ 'GET /generate/g1/status': { status: 'processing' } });
    const { toolkit, slept } = timedKit(api);
    const r = await toolkit.call('wait_for_job', { kind: 'generation', job_id: 'g1', timeout_seconds: 100000 });
    expect(r.payload.timed_out).toBe(true);
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300_000);
  });
});

describe('get_download_link', () => {
  it('returns storage links as they are, and checks them WITHOUT the API key', async () => {
    const api = routedApi({ 'GET /music-generation/jobs/m1': { id: 'm1', status: 'completed', result: { audio_url: SIGNED } } });
    const web = externalWeb({ [SIGNED]: [200, '', { 'content-type': 'audio/wav', 'content-length': '480000' }] });
    const toolkit = kit(api, { fetchExternal: web.fetch, lookup: publicDns() });
    const { payload, isError } = await toolkit.call('get_download_link', { kind: 'music', job_id: 'm1', check: true });
    expect(isError, JSON.stringify(payload)).toBe(false);
    expect(payload.result.links).toEqual([
      {
        field: 'result.audio_url',
        url: SIGNED,
        type: 'storage',
        requires_api_key: false,
        check: { reachable: true, status: 200, content_type: 'audio/wav', content_length: 480000 },
      },
    ]);
    expect(web.calls).toHaveLength(1);
    expect(web.calls[0]).toMatchObject({ url: SIGNED, method: 'HEAD' });
    expect(web.calls[0]!.headers).toEqual({});
    expect(JSON.stringify(web.calls)).not.toContain(KEY);
    // Only the job status went to the API, with the key.
    expect(api.seen()).toEqual(['GET /music-generation/jobs/m1']);
  });

  it('marks API links as needing the key and never fetches them', async () => {
    const api = routedApi({
      'GET /audio-processing/jobs/i1': {
        jobId: 'i1',
        status: 'completed',
        result: { tracks: [{ id: 't1', name: 'vocals', audioUrl: '/api/v1/audio-processing/jobs/i1/tracks/t1', gcsUrl: SIGNED }] },
      },
    });
    const web = externalWeb({ [SIGNED]: [200, ''] });
    const toolkit = kit(api, { fetchExternal: web.fetch, lookup: publicDns() });
    const { payload } = await toolkit.call('get_download_link', { kind: 'isolation', job_id: 'i1', check: true });
    const links = payload.result.links;
    expect(links.find((l: any) => l.type === 'api')).toMatchObject({
      url: `${API_ORIGIN}/api/v1/audio-processing/jobs/i1/tracks/t1`,
      requires_api_key: true,
      check: { skipped: expect.stringMatching(/not checked/) },
    });
    expect(links.find((l: any) => l.type === 'storage').url).toBe(SIGNED);
    expect(web.calls.map((c) => c.url)).toEqual([SIGNED]);
    expect(api.seen()).toEqual(['GET /audio-processing/jobs/i1']);
    expect(payload.result.how_to).toMatch(/never reveals/);
    expect(JSON.stringify(payload)).not.toContain(KEY);
  });

  it('classifies a given url; inline data is refused', async () => {
    const toolkit = kit(routedApi());
    let r = await toolkit.call('get_download_link', { url: SIGNED });
    expect(r.payload.result.links[0]).toMatchObject({ type: 'storage', requires_api_key: false });
    r = await toolkit.call('get_download_link', { url: `${API_ORIGIN}/api/v1/video-dubbing/projects/p1/download/hi` });
    expect(r.payload.result.links[0]).toMatchObject({ type: 'api', requires_api_key: true });
    r = await toolkit.call('get_download_link', { url: 'data:audio/wav;base64,AAAA' });
    expect(r.payload.result.links).toEqual([]);
    expect(r.payload.result.omitted_links[0].reason).toMatch(/inline file data/);
    r = await toolkit.call('get_download_link', { url: SIGNED, kind: 'music', job_id: 'm1' });
    expect(r.isError).toBe(true);
  });

  it('does not check links on private addresses', async () => {
    const web = externalWeb();
    const toolkit = kit(routedApi(), { fetchExternal: web.fetch, lookup: publicDns({ 'files.internal.test': ['10.1.1.1'] }) });
    const r = await toolkit.call('get_download_link', { url: 'https://files.internal.test/a.mp3', check: true });
    expect(r.payload.result.links[0].check).toMatchObject({ reachable: false, reason: expect.stringMatching(/private/) });
    expect(web.calls).toEqual([]);
  });

  it('says to wait when the job is still running', async () => {
    const api = routedApi({ 'GET /generate/g1/status': { status: 'processing', progress: 40 } });
    const { payload } = await kit(api).call('get_download_link', { kind: 'generation', job_id: 'g1' });
    expect(payload.result.links).toEqual([]);
    expect(payload.result.next_step).toMatch(/wait_for_job/);
  });

  it('classifyLink', () => {
    expect(classifyLink('/api/v1/x', API_ORIGIN)).toEqual({ type: 'api', url: `${API_ORIGIN}/api/v1/x` });
    expect(classifyLink(`${API_ORIGIN}/api/v1/x`, API_ORIGIN)).toEqual({ type: 'api', url: `${API_ORIGIN}/api/v1/x` });
    expect(classifyLink('gs://bucket/blob', API_ORIGIN)).toHaveProperty('reason');
    expect(classifyLink('nonsense', API_ORIGIN)).toHaveProperty('reason');
  });
});
