import http from 'node:http';
import process from 'node:process';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import {
  ActualClient,
  getConnectionConfigFromEnv,
} from './actual';
import { createActualMcpServer } from './server';

declare const __MCP_SERVER_VERSION__: string;

function usage(): string {
  return [
    'actual-mcp — MCP server for Actual Budget (full read/write access)',
    '',
    'Usage:',
    '  actual-mcp                     stdio transport (default, for Claude/agents)',
    '  actual-mcp --http-port <port>  streamable HTTP transport',
    '  actual-mcp --readonly          disable all write tools',
    '  actual-mcp --help              this help',
    '',
    'Environment:',
    '  ACTUAL_DATA_DIR        local budget directory (local mode)',
    '  ACTUAL_SERVER_URL      sync server URL (server mode)',
    '  ACTUAL_PASSWORD        server password',
    '  ACTUAL_SESSION_TOKEN   server session token (instead of password)',
    '  ACTUAL_BUDGET_SYNC_ID  budget to open (id in local mode, sync id in server mode)',
    '  ACTUAL_BUDGET_PASSWORD password of an encrypted server budget',
    '  ACTUAL_MCP_READONLY=1  disable write tools',
    '',
    `version ${__MCP_SERVER_VERSION__}`,
  ].join('\n');
}

function parseArgs(argv: string[]): {
  httpPort: number | null;
  readonly: boolean;
} {
  let httpPort: number | null = null;
  let readonly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        console.log(usage());
        process.exit(0);
        break;
      case '--version':
      case '-v':
        console.log(__MCP_SERVER_VERSION__);
        process.exit(0);
        break;
      case '--readonly':
        readonly = true;
        break;
      case '--http-port': {
        const raw = argv[++i];
        if (!raw || !/^\d+$/.test(raw)) {
          console.error('--http-port requires a numeric port');
          process.exit(2);
        }
        httpPort = Number.parseInt(raw, 10);
        break;
      }
      default:
        console.error(`Unknown argument: ${arg}\n\n${usage()}`);
        process.exit(2);
    }
  }

  if (!readonly && process.env.ACTUAL_MCP_READONLY === '1') {
    readonly = true;
  }
  if (httpPort === null && process.env.ACTUAL_MCP_HTTP_PORT) {
    httpPort = Number.parseInt(process.env.ACTUAL_MCP_HTTP_PORT, 10);
  }

  return { httpPort, readonly };
}

async function runStdio(readonly: boolean): Promise<void> {
  const client = new ActualClient(getConnectionConfigFromEnv());
  const server = createActualMcpServer(client, { readonly });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

async function runHttp(port: number, readonly: boolean): Promise<void> {
  const client = new ActualClient(getConnectionConfigFromEnv());
  const server = createActualMcpServer(client, { readonly });

  const httpServer = http.createServer(async (req, res) => {
    // Stateless streamable HTTP: one transport per request.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on('close', () => {
      void transport.close();
    });

    await server.connect(transport);

    const body = req.method === 'POST' ? await readBody(req) : undefined;
    await transport.handleRequest(req, res, body);
  });

  httpServer.listen(port, '127.0.0.1', () => {
    console.error(`actual-mcp listening on http://127.0.0.1:${port}/mcp`);
  });

  const shutdown = () => {
    httpServer.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main(): Promise<void> {
  const { httpPort, readonly } = parseArgs(process.argv.slice(2));

  // Self-hosted servers often use self-signed certificates; the operator
  // opts in with ACTUAL_MCP_TLS_INSECURE=1. Set before any network use.
  if (process.env.ACTUAL_MCP_TLS_INSECURE === '1') {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }

  if (httpPort !== null) {
    await runHttp(httpPort, readonly);
  } else {
    await runStdio(readonly);
  }
}

void main().catch(error => {
  console.error('actual-mcp fatal error:', error);
  process.exit(1);
});
