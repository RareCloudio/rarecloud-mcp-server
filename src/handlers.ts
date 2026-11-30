// Internal: shared by the library entry (lib.ts) and the stdio entry
// (index.ts). Not part of the public API.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import type { RareCloudClient } from './client.js';
import { TOOLS, findTool } from './tools/index.js';

/** Registers the ListTools and CallTool handlers; `clientFor` is called once per tool call. */
export function attachToolHandlers(server: Server, clientFor: () => RareCloudClient): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = findTool(req.params.name);
    if (!tool) {
      return {
        content: [{ type: 'text' as const, text: `Unknown tool: ${req.params.name}` }],
        isError: true,
      };
    }
    const client = clientFor();
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const result = await tool.handler(client, args);
    // ServerResult is a union over sync/async/task shapes — our handlers
    // are always sync-completion (content + isError). Cast keeps the
    // SDK happy without forcing every tool to declare task metadata.
    return result as unknown as Awaited<ReturnType<typeof tool.handler>> & { _meta?: Record<string, unknown> };
  });
}
