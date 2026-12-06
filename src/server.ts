/**
 * The MCP server (transport-independent): tools, resource templates and
 * prompts of the toolkit's enabled groups, served by one {@link Toolkit}.
 * Call `await toolkit.ready()` first so the instructions name the groups
 * (the handlers wait for it too).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import type { Args, Toolkit } from './core.js';
import { VERSION } from './version.js';

const dump = (payload: unknown) => JSON.stringify(payload, null, 2);

export function buildServer(toolkit: Toolkit): Server {
  const info = toolkit.spec.server ?? { name: 'voicemint' };
  const instructions = toolkit.instructions();
  const server = new Server(
    { name: info.name, version: VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      ...(instructions ? { instructions } : {}),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await toolkit.ready()).tools.map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      inputSchema: t.input_schema,
      annotations: { ...(t.title ? { title: t.title } : {}), ...t.annotations },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { payload, isError } = await toolkit.call(request.params.name, (request.params.arguments ?? {}) as Args);
    return { content: [{ type: 'text' as const, text: dump(payload) }], ...(isError ? { isError: true } : {}) };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: (await toolkit.ready()).resources.map((r) => ({
      uriTemplate: r.uri_template,
      name: r.name,
      ...(r.title ? { title: r.title } : {}),
      ...(r.description ? { description: r.description } : {}),
      mimeType: r.mime_type ?? 'application/json',
    })),
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    const text = await toolkit.readResource(uri);
    return { contents: [{ uri, mimeType: 'application/json', text }] };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [...(await toolkit.ready()).prompts.values()].map((p) => ({
      name: p.name,
      ...(p.title ? { title: p.title } : {}),
      ...(p.description ? { description: p.description } : {}),
      arguments: (p.arguments ?? []).map((a) => ({
        name: a.name,
        ...(a.description ? { description: a.description } : {}),
        required: !!a.required,
      })),
    })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const name = request.params.name;
    await toolkit.ready();
    const text = toolkit.renderPrompt(name, (request.params.arguments ?? {}) as Record<string, string>);
    return {
      description: toolkit.prompts.get(name)?.description ?? '',
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }],
    };
  });

  return server;
}
