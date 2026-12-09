import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { ActualClient } from './actual';
import { registerTools } from './tools';

declare const __MCP_SERVER_VERSION__: string;

export type McpServerOptions = {
  /** Disable every write tool. */
  readonly: boolean;
  /** MCP server name reported to clients. */
  name?: string;
  /** MCP server version reported to clients. */
  version?: string;
};

/**
 * Creates the MCP server. Tools are registered lazily against the Actual
 * client, which connects to the budget on the first tool call.
 */
export function createActualMcpServer(
  client: ActualClient,
  options: McpServerOptions,
): McpServer {
  const server = new McpServer(
    {
      name: options.name ?? 'actual-budget',
      version: options.version ?? __MCP_SERVER_VERSION__,
    },
    {
      capabilities: { tools: {} },
      instructions:
        'Actual Budget MCP server. ' +
        'Amounts are integers in minor units (₱125.50 → 12550); use amount_to_integer and integer_to_amount to convert. ' +
        'Entities are referenced by their UUID ids; use get_id_by_name to look them up. ' +
        'Use run_query (AQL) for anything not covered by a dedicated tool.',
    },
  );

  registerTools(server, {
    client,
    readonly: options.readonly,
  });

  return server;
}
