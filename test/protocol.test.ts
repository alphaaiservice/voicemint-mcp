// MCP protocol smoke test over the in-memory transport: initialize,
// tools/list (with annotations), a read tool against the mocked API, the
// confirm flow, resources and prompts.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { loadSpec } from '../src/core.js';
import { buildServer } from '../src/server.js';
import { VERSION } from '../src/version.js';
import { kit, routedApi } from './helpers.js';

const text = (result: any): any => JSON.parse(result.content[0].text);

describe('MCP protocol (in memory)', () => {
  it('serves the catalogue', async () => {
    const api = routedApi({
      'GET /agents': { items: [{ id: 'a1', name: 'Clinic reminder bot' }], total: 1 },
      'GET /agents/a1': { id: 'a1', name: 'Clinic reminder bot' },
      'GET /agents/numbers': { items: [] },
      'GET /credits/balance': { total_available: 10 },
      'GET /agents/calls/c1': { id: 'c1', to_number: '+919876543210', transcript: [] },
    });
    const server = buildServer(kit(api));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'vitest', version: '0' });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      expect(client.getServerVersion()).toMatchObject({ name: 'voicemint', version: VERSION });
      expect(client.getInstructions()).toContain('confirm_token');

      const spec = Object.fromEntries(loadSpec().tools.map((t) => [t.name, t]));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(Object.keys(spec));
      const place = tools.find((t) => t.name === 'place_call')!;
      expect(place.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true, readOnlyHint: false });
      const listing = tools.find((t) => t.name === 'list_agents')!;
      expect(listing.annotations?.readOnlyHint).toBe(true);
      expect(listing.inputSchema).toEqual(spec.list_agents!.input_schema);

      const result = await client.callTool({ name: 'list_agents', arguments: { limit: 1 } });
      expect(result.isError).toBeFalsy();
      expect(text(result).result.items[0].name).toBe('Clinic reminder bot');

      const preview = await client.callTool({ name: 'place_call', arguments: { agent_id: 'a1', to: '+919876543210' } });
      expect(preview.isError).toBeFalsy();
      expect(text(preview).status).toBe('confirmation_required');

      const bad = await client.callTool({ name: 'get_agent', arguments: { agent_id: 'zz' } });
      expect(bad.isError).toBe(true);

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(new Set(resourceTemplates.map((t) => t.uriTemplate))).toEqual(
        new Set(loadSpec().resources.map((r) => r.uri_template)),
      );
      const res = await client.readResource({ uri: 'voicemint://calls/c1/transcript' });
      expect(String((res.contents[0] as { text: string }).text)).toContain('+********3210');

      const { prompts } = await client.listPrompts();
      expect(new Set(prompts.map((p) => p.name))).toEqual(new Set(loadSpec().prompts.map((p) => p.name)));
      const got = await client.getPrompt({ name: 'summarise_campaign', arguments: { campaign_id: 'k1' } });
      expect((got.messages[0]!.content as { text: string }).text).toContain('k1');
    } finally {
      await client.close();
    }
    expect(api.seen()).not.toContain('POST /agents/calls');
  });
});

async function connected(toolkit: ReturnType<typeof kit>) {
  await toolkit.ready();
  const server = buildServer(toolkit);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'vitest', version: '0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

describe('MCP protocol per tool group', () => {
  const spec = loadSpec();
  const inGroup = (g: string) => spec.tools.filter((t) => t.groups.includes(g as never) || t.groups.includes('jobs')).map((t) => t.name);

  it.each(['agents', 'voice', 'music', 'video', 'image', 'meet', 'jobs'])('lists only the %s tools (plus jobs)', async (group) => {
    const client = await connected(kit(routedApi(), { toolsets: [group] }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(inGroup(group));
      for (const name of ['get_job', 'wait_for_job', 'get_download_link', 'credit_balance']) expect(tools.map((t) => t.name)).toContain(name);
      const { prompts } = await client.listPrompts();
      for (const p of prompts) expect(spec.prompts.find((x) => x.name === p.name)!.group).toBe(group);
      const { resourceTemplates } = await client.listResourceTemplates();
      for (const r of resourceTemplates) expect(spec.resources.find((x) => x.uri_template === r.uriTemplate)!.group).toBe(group);
      expect(client.getInstructions()).toContain(`Enabled tool groups: ${group === 'jobs' ? 'jobs' : `${group}, jobs`}.`);
    } finally {
      await client.close();
    }
  });

  it('keeps tool counts per group small', () => {
    for (const g of ['agents', 'voice', 'music', 'video', 'image', 'meet', 'jobs']) {
      expect(spec.tools.filter((t) => t.groups.includes(g as never)).length, g).toBeLessThanOrEqual(20);
    }
  });

  it('auto mode lists what the key may use', async () => {
    const api = routedApi({
      'GET /agents': [403, { detail: 'no' }],
      'GET /meet/categories': [403, { detail: 'no' }],
      'GET /credits/balance': { total_available: 1 },
    });
    const client = await connected(kit(api, { toolsets: 'auto' }));
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('generate_music');
      expect(names).toContain('text_to_speech');
      expect(names).not.toContain('list_agents');
      expect(names).not.toContain('list_meets');
      const preview = await client.callTool({ name: 'generate_image', arguments: { prompt: 'cat' } });
      expect(text(preview).status).toBe('confirmation_required');
      expect(api.seen()).not.toContain('POST /generate/image');
    } finally {
      await client.close();
    }
  });
});

