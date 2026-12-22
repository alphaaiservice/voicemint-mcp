// Confirm-tools: preview first, then run only with a valid, unexpired,
// unused token minted for exactly the same arguments and the same key.
import { afterEach, describe, expect, it } from 'vitest';

import { ConfirmStore, Toolkit, canonicalJson } from '../src/core.js';
import { clientFor, kit, routedApi } from './helpers.js';

const PLACE = { agent_id: 'a1', to: '+919876543210', from_number_id: 'n1' };
const callApi = () =>
  routedApi({
    'GET /agents/a1': { id: 'a1', name: 'Clinic reminder bot', live_version: 2 },
    'GET /agents/numbers': { items: [{ id: 'n1', number: '+14155550100', provider: 'twilio' }] },
    'GET /credits/balance': { total_available: 900 },
    'POST /agents/calls': [201, { call_id: 'c9', status: 'ringing' }],
  });

afterEach(() => {
  delete process.env.VOICEMINT_MCP_ALLOW_UNCONFIRMED;
});

describe('place_call', () => {
  it('previews (recipient, from number, agent, credits), then runs with the token', async () => {
    const api = callApi();
    const toolkit = kit(api);
    const first = await toolkit.call('place_call', PLACE);
    expect(first.isError).toBe(false);
    expect(first.payload.status).toBe('confirmation_required');
    expect(api.seen()).not.toContain('POST /agents/calls');
    const p = first.payload.preview;
    expect(p.to).toBe('+919876543210');
    expect(p.from_number.number).toBe('+14155550100');
    expect(p.agent.name).toBe('Clinic reminder bot');
    expect(p.credits.balance).toBe(900);
    expect(p.summary).toContain('Clinic reminder bot');
    const done = await toolkit.call('place_call', { ...PLACE, confirm_token: first.payload.confirm_token });
    expect(done.isError).toBe(false);
    expect(done.payload.result.call_id).toBe('c9');
    expect(api.last.body).toEqual(PLACE);
  });

  it('accepts a token once', async () => {
    const api = callApi();
    const toolkit = kit(api);
    const token = (await toolkit.call('place_call', PLACE)).payload.confirm_token;
    expect((await toolkit.call('place_call', { ...PLACE, confirm_token: token })).isError).toBe(false);
    const again = await toolkit.call('place_call', { ...PLACE, confirm_token: token });
    expect(again.isError).toBe(true);
    expect(again.payload.error.message).toContain('already used');
    expect(api.seen().filter((s) => s === 'POST /agents/calls')).toHaveLength(1);
  });

  it('refuses an expired token', async () => {
    let now = 1_000_000;
    const api = callApi();
    const toolkit = kit(api, { confirm: new ConfirmStore('s', 300, () => now) });
    const token = (await toolkit.call('place_call', PLACE)).payload.confirm_token;
    now += 301;
    const r = await toolkit.call('place_call', { ...PLACE, confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.payload.error.message).toContain('expired');
    expect(api.seen()).not.toContain('POST /agents/calls');
  });

  it('refuses tampered arguments, forged tokens, other secrets and other keys', async () => {
    const api = callApi();
    const shared = new ConfirmStore('s');
    const toolkit = kit(api, { confirm: shared, subject: 'key-a' });
    const token = (await toolkit.call('place_call', PLACE)).payload.confirm_token;
    for (const changed of [{ ...PLACE, to: '+15550001111' }, { ...PLACE, variables: { x: '1' } }]) {
      expect((await toolkit.call('place_call', { ...changed, confirm_token: token })).isError).toBe(true);
    }
    const forged = `${token.split('.')[0]}.${'0'.repeat(64)}`;
    expect((await toolkit.call('place_call', { ...PLACE, confirm_token: forged })).isError).toBe(true);
    expect((await toolkit.call('place_call', { ...PLACE, confirm_token: 'garbage' })).isError).toBe(true);
    const otherSecret = new Toolkit(clientFor(api), { confirm: new ConfirmStore('t'), subject: 'key-a' });
    expect((await otherSecret.call('place_call', { ...PLACE, confirm_token: token })).isError).toBe(true);
    const otherKey = new Toolkit(clientFor(api), { confirm: shared, subject: 'key-b' });
    expect((await otherKey.call('place_call', { ...PLACE, confirm_token: token })).isError).toBe(true);
    expect(api.seen()).not.toContain('POST /agents/calls');
  });

  it('ignores argument key order', async () => {
    const api = callApi();
    const toolkit = kit(api);
    const token = (await toolkit.call('place_call', PLACE)).payload.confirm_token;
    const reordered = Object.fromEntries(Object.entries({ ...PLACE, confirm_token: token }).reverse());
    expect((await toolkit.call('place_call', reordered)).isError).toBe(false);
    expect(canonicalJson({ b: 1, a: [2] })).toBe('{"a":[2],"b":1}');
  });

  it('VOICEMINT_MCP_ALLOW_UNCONFIRMED=1 skips the preview', async () => {
    process.env.VOICEMINT_MCP_ALLOW_UNCONFIRMED = '1';
    const api = callApi();
    const toolkit = new Toolkit(clientFor(api));
    expect(toolkit.allowUnconfirmed).toBe(true);
    expect((await toolkit.call('place_call', PLACE)).payload.result.call_id).toBe('c9');
  });
});

describe('other confirm tools', () => {
  it('campaigns need confirmation only to start and cancel', async () => {
    const camp = {
      id: 'k1', name: 'Dec', status: 'draft', agent_id: 'a1', counts: { pending: 40 },
      progress: { total: 40, done: 0 }, credits: { estimate: 1200, per_minute: 10 },
    };
    const api = routedApi({
      'GET /agents/campaigns/k1': camp,
      'GET /credits/balance': { total_available: 5000 },
      'POST /agents/campaigns/k1/start': { status: 'running' },
      'POST /agents/campaigns/k1/pause': { status: 'paused' },
    });
    const toolkit = kit(api);
    const preview = (await toolkit.call('control_campaign', { campaign_id: 'k1', action: 'start' })).payload;
    expect(preview.status).toBe('confirmation_required');
    expect(preview.preview.credits.estimate).toBe(1200);
    expect(preview.preview.summary).toContain('40 pending');
    const cancel = await toolkit.call('control_campaign', { campaign_id: 'k1', action: 'cancel' });
    expect(cancel.payload.status).toBe('confirmation_required');
    const pause = await toolkit.call('control_campaign', { campaign_id: 'k1', action: 'pause' });
    expect(pause.payload.result).toEqual({ status: 'paused' });
    const wrong = await toolkit.call('control_campaign', { campaign_id: 'k1', action: 'cancel', confirm_token: preview.confirm_token });
    expect(wrong.isError).toBe(true);
  });

  it('publish preview lists the changed fields', async () => {
    const api = routedApi({
      'GET /agents/a1': { id: 'a1', name: 'Bot', greeting: 'Hi', live_version: 4 },
      'GET /agents/a1/draft': { config: { name: 'Bot', greeting: 'Hello' }, updated_at: '2026-12-05T10:00:00Z' },
    });
    const { preview } = (await kit(api).call('publish_agent_version', { agent_id: 'a1' })).payload;
    expect(preview.changed_fields).toEqual(['greeting']);
    expect(preview.agent.live_version).toBe(4);
  });

  it('previews survive lookup failures', async () => {
    const api = routedApi();
    const wf = await kit(api).call('run_workflow', { workflow_id: 'w1' });
    expect(wf.isError).toBe(false);
    expect(wf.payload.status).toBe('confirmation_required');
    const call = await kit(api).call('place_call', PLACE);
    expect(call.payload.preview.agent.lookup_error).toBeTruthy();
  });
});
