// Side-effect-free library entry. Importing this module never touches stdio,
// process.exit or the environment, so a host (the RareCloud API serving a
// remote MCP endpoint) can build one server per HTTP request. The stdio
// entry in index.ts is a thin wrapper over the same handlers.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { RareCloudClient, type RareCloudClientConfig } from './client.js';
import { TOOLS, findTool } from './tools/index.js';
import { SERVER_VERSION } from './version.js';
import { createServer, SERVER_INSTRUCTIONS, SERVER_NAME } from './server.js';

export interface CreateServerOptions {
  /** e.g. 'https://api.rarecloud.io' or 'http://in-process/api' */
  endpoint: string;
  /** rc_pat_ or rc_oat_ */
  token: string;
  /** The remote passes `rarecloud-mcp-remote/<version>`. */
  userAgent?: string;
  fetch?: RareCloudClientConfig['fetch'];
  /** Defaults to SERVER_INSTRUCTIONS. */
  instructions?: string;
}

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

export function createRareCloudMcpServer(opts: CreateServerOptions): Server {
  const server = createServer(opts.instructions);
  const client = new RareCloudClient({
    endpoint: opts.endpoint.replace(/\/$/, ''),
    token: opts.token,
    userAgent: opts.userAgent,
    fetch: opts.fetch,
  });
  attachToolHandlers(server, () => client);
  return server;
}

export { TOOLS, findTool, SERVER_NAME, SERVER_VERSION, SERVER_INSTRUCTIONS };
