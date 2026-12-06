// Voice Lab, music, video and image tools that are more than one JSON call:
// uploads (file_url / file_path), audio answers turned into links, the
// generation confirm flow, and that no file bytes come back.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isPrivateAddress } from '../src/files.js';
import { KEY, audio, externalWeb, kit, publicDns, query, routedApi, type Api } from './helpers.js';

const CLIP = 'https://cdn.example.com/media/clip.mp3';
const VIDEO = 'https://cdn.example.com/media/promo.mp4';
const PNG = 'https://cdn.example.com/media/photo.png';

function web() {
  return externalWeb({
    [CLIP]: [200, new Uint8Array(3000), { 'content-type': 'audio/mpeg' }],
    [VIDEO]: [200, new Uint8Array(5000), { 'content-type': 'video/mp4' }],
    [PNG]: [200, new Uint8Array(1000), { 'content-type': 'image/png' }],
  });
}

/** A toolkit that runs confirm tools directly, with the fake web and DNS. */
function mediaKit(api: Api, w = web(), extra: Record<string, unknown> = {}) {
  return kit(api, { allowUnconfirmed: true, fetchExternal: w.fetch, lookup: publicDns(), ...extra });
}

describe('text_to_speech', () => {
  it('returns the stored audio link from the headers, never the audio', async () => {
    const api = routedApi({
      'POST /text-to-speech/': () =>
        audio({
          'x-audio-url': 'https://storage.googleapis.com/b/tts/1.mp3?X-Goog-Signature=abc',
          'x-history-entry-id': 'h1',
          'x-audio-duration': '1.25',
        }),
    });
    const { payload, isError } = await mediaKit(api).call('text_to_speech', { text: 'Namaste', voice: 'nova', provider: 'openai' });
    expect(isError, JSON.stringify(payload)).toBe(false);
    expect(api.last.body).toEqual({ text: 'Namaste', voice: 'nova', provider: 'openai', save_to_history: true });
    expect(api.last.headers.accept).toContain('audio/');
    expect(payload.result).toEqual({
      audio_url: 'https://storage.googleapis.com/b/tts/1.mp3?X-Goog-Signature=abc',
      requires_api_key: false,
      history_entry_id: 'h1',
      generation_seconds: 1.25,
      content_type: 'audio/mpeg',
      size_bytes: 2048,
    });
    expect(JSON.stringify(payload).length).toBeLessThan(1000);
  });

  it('says so when the API stored no copy', async () => {
    const api = routedApi({ 'POST /text-to-speech/': () => audio({}) });
    const { payload } = await mediaKit(api).call('text_to_speech', { text: 'Hi' });
    expect(payload.result.audio_url).toBeNull();
    expect(payload.result.note).toMatch(/no stored link/);
  });
});

describe('uploads', () => {
  it('transcribe_audio downloads file_url without the API key and uploads it as multipart', async () => {
    const w = web();
    const api = routedApi({ 'POST /speech-to-text/transcribe': { text: 'hello there', language: 'en' } });
    const { payload, isError } = await mediaKit(api, w).call('transcribe_audio', { file_url: CLIP, language: 'en', include_timestamps: true });
    expect(isError, JSON.stringify(payload)).toBe(false);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.headers).toEqual({});
    expect(w.calls[0]!.redirect).toBe('manual');
    expect(api.last.form).toBe(true);
    expect(api.last.body).toEqual({
      file: { filename: 'clip.mp3', size: 3000, type: 'audio/mpeg' },
      save_to_history: 'true',
      language: 'en',
      include_timestamps: 'true',
    });
    expect(payload.untrusted_content_warning).toMatch(/^UNTRUSTED DATA/);
    expect(payload.result.text).toBe('hello there');
  });

  it('refuses http, private addresses, redirects and oversize files before calling the API', async () => {
    const api = routedApi();
    const w = externalWeb({
      'https://cdn.example.com/moved.mp3': [302, '', { location: 'http://169.254.169.254/' }],
      'https://cdn.example.com/huge.mp3': [200, new Uint8Array(10), { 'content-length': String(30 * 1024 * 1024) }],
    });
    const toolkit = mediaKit(api, w, { lookup: publicDns({ 'internal.example.com': ['10.9.8.7'] }) });
    const tries: [Record<string, unknown>, RegExp][] = [
      [{ file_url: 'http://cdn.example.com/a.mp3' }, /https/],
      [{ file_url: 'https://127.0.0.1/a.mp3' }, /private/],
      [{ file_url: 'https://internal.example.com/a.mp3' }, /private/],
      [{ file_url: 'https://user:pw@cdn.example.com/a.mp3' }, /credentials/],
      [{ file_url: 'https://cdn.example.com/moved.mp3' }, /redirect/],
      [{ file_url: 'https://cdn.example.com/huge.mp3' }, /larger/],
      [{}, /exactly one of file_url or file_path/],
      [{ file_url: CLIP, file_path: '/tmp/a.mp3' }, /exactly one/],
    ];
    for (const [args, message] of tries) {
      const r = await toolkit.call('transcribe_audio', args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.payload.error.message).toMatch(message);
    }
    expect(api.calls).toEqual([]);
    expect(w.calls.every((c) => !('authorization' in c.headers))).toBe(true);
  });

  it('file_path works only when local files are allowed, and only for media files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vm-mcp-'));
    const mp3 = join(dir, 'note.mp3');
    writeFileSync(mp3, new Uint8Array(1234));
    const secret = join(dir, 'id_rsa');
    writeFileSync(secret, 'PRIVATE');
    const api = routedApi({ 'POST /speech-to-text/transcribe': { text: 'ok' } });

    const hosted = await mediaKit(api).call('transcribe_audio', { file_path: mp3 });
    expect(hosted.isError).toBe(true);
    expect(hosted.payload.error.message).toMatch(/only available with the local/);

    const local = mediaKit(api, web(), { allowLocalFiles: true });
    const ok = await local.call('transcribe_audio', { file_path: mp3 });
    expect(ok.isError, JSON.stringify(ok.payload)).toBe(false);
    expect(api.last.body.file).toEqual({ filename: 'note.mp3', size: 1234, type: 'audio/mpeg' });

    const bad = await local.call('transcribe_audio', { file_path: secret });
    expect(bad.isError).toBe(true);
    expect(bad.payload.error.message).toMatch(/audio, video or image/);
    expect(api.calls).toHaveLength(1);
  });

  it('clone_voice, isolate_voice and translate_audio send their form fields', async () => {
    const api = routedApi({
      'POST /voice-cloning/clone': { voice_id: 'v9', status: 'processing' },
      'POST /audio-processing/isolate': { jobId: 'iso1', status: 'pending', tracks: [] },
      'POST /translation/translate-audio-job': { job_id: 'tr1', status: 'pending' },
    });
    const toolkit = mediaKit(api);
    let r = await toolkit.call('clone_voice', { file_url: CLIP, voice_name: 'Asha', description: 'warm' });
    expect(r.isError, JSON.stringify(r.payload)).toBe(false);
    expect(api.last.body).toMatchObject({ voice_name: 'Asha', description: 'warm', file: { filename: 'clip.mp3' } });

    r = await toolkit.call('isolate_voice', { file_url: CLIP, preset: 'karaoke' });
    expect(api.last.body).toMatchObject({ preset: 'karaoke', options: '{}' });
    expect(r.payload.job).toEqual({ kind: 'isolation', job_id: 'iso1' });
    expect(r.payload.next_step).toMatch(/wait_for_job/);

    r = await toolkit.call('translate_audio', { file_url: CLIP, target_language: 'hi', preserve_voice: true });
    expect(api.last.body).toMatchObject({ target_language: 'hi', preserve_voice: 'true' });
    expect(r.payload.job).toEqual({ kind: 'translation', job_id: 'tr1' });
  });

  it('change_voice sends effects as JSON and returns the processed link', async () => {
    const api = routedApi({
      'POST /voice-effects/apply': () => audio({ 'x-processed-url': 'https://storage.googleapis.com/b/fx/1.wav', 'x-history-id': 'fx1' }),
    });
    const effects = [{ type: 'pitch_shift', parameters: { semitones: 4 } }];
    const { payload, isError } = await mediaKit(api).call('change_voice', { file_url: CLIP, effects });
    expect(isError, JSON.stringify(payload)).toBe(false);
    expect(JSON.parse(api.last.body.effects)).toEqual(effects);
    expect(api.last.body.save_to_history).toBe('true');
    expect(payload.result).toMatchObject({ audio_url: 'https://storage.googleapis.com/b/fx/1.wav', history_entry_id: 'fx1' });
  });

  it('list_voices reads the catalogue or the cloned voices', async () => {
    const api = routedApi({ 'GET /voice-profiles/catalog': { categories: [] }, 'GET /voice-cloning/voices': [] });
    const toolkit = mediaKit(api);
    await toolkit.call('list_voices', { category: 'narration', limit: 5, status: 'ignored-for-premade' });
    expect(api.last.path).toBe('/voice-profiles/catalog');
    expect(query(api.last)).toEqual({ category: 'narration', limit: '5' });
    await toolkit.call('list_voices', { kind: 'cloned', status: 'completed' });
    expect(api.last.path).toBe('/voice-cloning/voices');
    expect(query(api.last)).toEqual({ status: 'completed' });
  });
});

describe('dub_video', () => {
  it('creates a project, uploads, dubs and returns links', async () => {
    const api = routedApi({
      'POST /video-dubbing/projects': { id: 'p1', status: 'uploaded' },
      'POST /video-dubbing/projects/p1/upload': { id: 'p1', status: 'transcribed' },
      'POST /video-dubbing/projects/p1/dub': {
        id: 'p1',
        status: 'completed',
        dubbed_tracks: { hi: { language: 'hi', translated_text: 'namaste', audio_url: 'https://storage.googleapis.com/b/dub/hi.mp3' } },
      },
    });
    const { payload, isError } = await mediaKit(api).call('dub_video', { file_url: VIDEO, target_language: 'hi', voice_id: 'nova' });
    expect(isError, JSON.stringify(payload)).toBe(false);
    expect(api.seen()).toEqual(['POST /video-dubbing/projects', 'POST /video-dubbing/projects/p1/upload', 'POST /video-dubbing/projects/p1/dub']);
    expect(api.calls[0]!.body.title).toMatch(/promo\.mp4/);
    expect(api.calls[1]!.body.file).toEqual({ filename: 'promo.mp4', size: 5000, type: 'video/mp4' });
    expect(api.calls[2]!.body).toEqual({ target_language: 'hi', voice_id: 'nova' });
    expect(payload.untrusted_content_warning).toBeTruthy();
    expect(payload.job).toEqual({ kind: 'dubbing', job_id: 'p1' });
    expect(payload.download_links).toEqual([
      { field: 'dubbed_tracks.hi.audio_url', url: 'https://storage.googleapis.com/b/dub/hi.mp3', type: 'storage', requires_api_key: false },
      {
        field: 'download.hi',
        url: 'https://api.example.test/api/v1/video-dubbing/projects/p1/download/hi',
        type: 'api',
        requires_api_key: true,
      },
    ]);
  });

  it('names the created project when a later step fails', async () => {
    const api = routedApi({
      'POST /video-dubbing/projects': { id: 'p2' },
      'POST /video-dubbing/projects/p2/upload': [400, { detail: 'Unsupported video format' }],
    });
    const { payload, isError } = await mediaKit(api).call('dub_video', { file_url: VIDEO, target_language: 'hi' });
    expect(isError).toBe(true);
    expect(payload.error.message).toMatch(/Unsupported video format.*p2/);
  });
});

describe('music, video, image', () => {
  it('generate_music starts an async job with the arguments as parameters', async () => {
    const api = routedApi({ 'POST /music-generation/generate-async': [202, { id: 'm1', status: 'queued' }] });
    const { payload } = await mediaKit(api).call('generate_music', {
      style: 'pop',
      duration_seconds: 30,
      tempo_bpm: 120,
      mood: 'happy',
      parameters: { energy: 0.9 },
    });
    expect(api.last.body).toEqual({ style: 'pop', parameters: { energy: 0.9, duration: 30, tempo: 120, mood: 'happy' } });
    expect(payload.job).toEqual({ kind: 'music', job_id: 'm1' });
  });

  it('create_song, generate_video and generate_image point at their jobs', async () => {
    const api = routedApi({
      'POST /music/songs': { id: 42, status: 'generating_music', music_job_id: 'sj1' },
      'POST /generate/video': { generation_id: 'g1', status: 'pending', credits_estimated: 20 },
      'POST /generate/image': { generation_id: 'g2', status: 'pending' },
    });
    const toolkit = mediaKit(api);
    expect((await toolkit.call('create_song', { prompt: 'Rain' })).payload.job).toEqual({ kind: 'song', job_id: 42 });
    expect((await toolkit.call('generate_video', { prompt: 'Waves' })).payload.job).toEqual({ kind: 'generation', job_id: 'g1' });
    expect((await toolkit.call('generate_image', { prompt: 'Cat' })).payload.job).toEqual({ kind: 'generation', job_id: 'g2' });
  });

  it('edit_image works on a generation, or uploads a file as an asset first', async () => {
    const api = routedApi({
      'POST /assets/upload': { id: 'as1', url: 'https://storage.googleapis.com/b/a.png' },
      'POST /generate/image-tool': { generation_id: 'g3', status: 'pending' },
    });
    const toolkit = mediaKit(api);
    await toolkit.call('edit_image', { tool: 'upscale_2x', generation_id: 'g2' });
    expect(api.last.body).toEqual({ tool: 'upscale_2x', generation_id: 'g2' });

    const r = await toolkit.call('edit_image', { tool: 'remove_bg', file_url: PNG, parameters: { feather: 2 } });
    expect(api.seen().slice(-2)).toEqual(['POST /assets/upload', 'POST /generate/image-tool']);
    expect(api.calls.at(-2)!.body.file).toEqual({ filename: 'photo.png', size: 1000, type: 'image/png' });
    expect(api.last.body).toEqual({ tool: 'remove_bg', asset_id: 'as1', parameters: { feather: 2 } });
    expect(r.payload.uploaded_asset_id).toBe('as1');

    const both = await toolkit.call('edit_image', { tool: 'remove_bg', file_url: PNG, generation_id: 'g2' });
    expect(both.isError).toBe(true);
  });

  it('never returns inline file data', async () => {
    const api = routedApi({ 'GET /music/songs/1': { id: 1, audio_url: `data:audio/wav;base64,${'A'.repeat(5000)}` } });
    const { payload } = await mediaKit(api).call('get_song', { song_id: 1 });
    expect(payload.result.audio_url).toMatch(/^\[inline file data omitted/);
  });
});

describe('confirmation on paid generations', () => {
  const GEN: [string, Record<string, unknown>, string, RegExp][] = [
    ['text_to_speech', { text: 'Hello world', voice: 'nova' }, 'POST /text-to-speech/', /11 characters.*nova/],
    ['generate_music', { style: 'pop', duration_seconds: 30 }, 'POST /music-generation/generate-async', /30-second pop/],
    ['create_song', { prompt: 'A jingle', duration_seconds: 30 }, 'POST /music/songs', /30-second/],
    ['generate_video', { prompt: 'Waves', duration: 5 }, 'POST /generate/video', /5-second.*Waves/],
    ['generate_image', { prompt: 'Cat', num_outputs: 2 }, 'POST /generate/image', /2 image/],
    ['edit_image', { tool: 'upscale_4x', generation_id: 'g1' }, 'POST /generate/image-tool', /upscale_4x on generation g1/],
    ['clone_voice', { voice_name: 'Asha', file_url: CLIP }, 'POST /voice-cloning/clone', /'Asha' from the file at https/],
    ['change_voice', { effects: [{ type: 'robot' }], file_url: CLIP }, 'POST /voice-effects/apply', /1 voice effect/],
    ['isolate_voice', { file_url: CLIP }, 'POST /audio-processing/isolate', /preset default/],
    ['translate_audio', { target_language: 'hi', file_url: CLIP }, 'POST /translation/translate-audio-job', /into hi/],
    ['dub_video', { target_language: 'hi', file_url: VIDEO }, 'POST /video-dubbing/projects', /Dub the file at .*promo\.mp4 into hi/],
  ];

  it.each(GEN)('%s previews (summary, credits) and runs only with the token', async (name, args, route, summary) => {
    const w = web();
    const api = routedApi({
      'GET /credits/balance': { total_available: 321 },
      [route]: route.includes('text-to-speech') || route.includes('voice-effects')
        ? () => audio({ 'x-audio-url': 'https://s.example/a.mp3' })
        : { id: 'x', generation_id: 'x', job_id: 'x', jobId: 'x' },
      'POST /video-dubbing/projects/x/upload': { id: 'x' },
      'POST /video-dubbing/projects/x/dub': { id: 'x', status: 'completed' },
    });
    const toolkit = kit(api, { fetchExternal: w.fetch, lookup: publicDns() });
    const first = await toolkit.call(name, args);
    expect(first.isError, JSON.stringify(first.payload)).toBe(false);
    expect(first.payload.status).toBe('confirmation_required');
    const preview = first.payload.preview;
    expect(preview.summary).toMatch(summary);
    expect(preview.credits).toMatchObject({ balance: 321, estimate: null });
    expect(preview.credits.note).toMatch(/charged per generation/);
    expect(api.seen()).toEqual(['GET /credits/balance']);
    expect(w.calls).toEqual([]); // the preview does not download the input

    const done = await toolkit.call(name, { ...args, confirm_token: first.payload.confirm_token });
    expect(done.isError, JSON.stringify(done.payload)).toBe(false);
    expect(api.seen()).toContain(route);

    const reused = await toolkit.call(name, { ...args, confirm_token: first.payload.confirm_token });
    expect(reused.isError).toBe(true);
    expect(reused.payload.error.message).toMatch(/already used/);
  });

  it('delete_voice previews the voice by name', async () => {
    const api = routedApi({
      'GET /voice-cloning/voice/v1': { id: 'v1', name: 'Asha', status: 'completed' },
      'DELETE /voice-cloning/voice/v1': { message: 'deleted' },
    });
    const toolkit = kit(api);
    const first = await toolkit.call('delete_voice', { voice_id: 'v1' });
    expect(first.payload.preview.summary).toContain("'Asha'");
    expect(api.seen()).not.toContain('DELETE /voice-cloning/voice/v1');
    await toolkit.call('delete_voice', { voice_id: 'v1', confirm_token: first.payload.confirm_token });
    expect(api.last.method).toBe('DELETE');
    expect(api.last.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('shows a null balance (not an error) when the key cannot read credits', async () => {
    const api = routedApi({ 'GET /credits/balance': [403, { detail: 'no media permission' }] });
    const first = await kit(api).call('generate_image', { prompt: 'Cat' });
    expect(first.payload.preview.credits.balance).toBeNull();
  });
});

describe('isPrivateAddress', () => {
  it('knows the private ranges', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip']) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});
