import http from 'node:http';
import process from 'node:process';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import {
  ActualClient,
  getConnectionConfigFromEnv,
} from './actual';
import {
  getMaxBodyBytes,
  isValidBearerToken,
  PayloadTooLargeError,
  readBody,
  requireHttpToken,
} from './http-auth';
import { createActualMcpServer } from './server';

declare const __MCP_SERVER_VERSION__: string;

function usage(): string {
  return [
    'actual-mcp — MCP server for Actual Budget (full read/write access)',
    '',
    'Usage:',
    '  actual-mcp                     stdio transport (default, for Claude/agents)',
    '  actual-mcp --http-port <port>  streamable HTTP transport (requires ACTUAL_MCP_HTTP_TOKEN)',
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
    '  ACTUAL_MCP_HTTP_TOKEN  bearer token required in HTTP mode (server refuses to start without it)',
    '  ACTUAL_MCP_MAX_BODY_BYTES  max HTTP request body bytes (default 10485760)',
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

function sendJsonError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

async function runHttp(port: number, readonly: boolean): Promise<void> {
  // Fail closed: HTTP mode never starts without a bearer token.
  const token = requireHttpToken();
  const maxBodyBytes = getMaxBodyBytes();

  // The Actual client is shared across requests: ActualClient.connect() is
  // idempotent (it memoizes the in-flight init promise and session), and
  // tools call it lazily per tool invocation.
  const client = new ActualClient(getConnectionConfigFromEnv());

  const httpServer = http.createServer(async (req, res) => {
    try {
      // Bearer-token auth on every request, including GET.
      if (!isValidBearerToken(req.headers.authorization, token)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        sendJsonError(res, 401, 'Unauthorized');
        return;
      }

      // Stateless streamable HTTP: one fresh McpServer and transport per
      // request. A connected McpServer cannot be reconnected (the SDK
      // throws on a concurrent/second connect), so sharing one instance
      // across requests crashes on the second request.
      const server = createActualMcpServer(client, { readonly });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        // DNS-rebinding protection (SDK 1.32.2 option names, verified in
        // webStandardStreamableHttp.d.ts): only loopback Host/Origin values
        // for this port are accepted.
        enableDnsRebindingProtection: true,
        allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
        allowedOrigins: [
          `http://127.0.0.1:${port}`,
          `http://localhost:${port}`,
        ],
        // Defense in depth only: we read (and cap) the body ourselves and
        // pass it as parsedBody, a path where the SDK does not apply this.
        maxRequestBodySize: maxBodyBytes,
      });
      res.on('close', () => {
        void transport.close().catch(() => undefined);
        void server.close().catch(() => undefined);
      });

      await server.connect(transport);

      // The SDK expects an already-parsed body (passing the raw string made
      // every POST fail JSON-RPC validation in SDK 1.32.2). Parse the capped
      // body ourselves; invalid JSON is a client 400, not a server 500.
      let body: unknown;
      if (req.method === 'POST') {
        const text = await readBody(req, maxBodyBytes);
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          sendJsonError(res, 400, 'Parse error: Invalid JSON');
          return;
        }
      }
      await transport.handleRequest(req, res, body);
    } catch (error) {
      const tooLarge = error instanceof PayloadTooLargeError;
      console.error('actual-mcp HTTP request error:', error);
      sendJsonError(
        res,
        tooLarge ? 413 : 500,
        tooLarge ? 'Payload Too Large' : 'Internal Server Error',
      );
      if (tooLarge) {
        // Stop reading an oversized upload once the 413 has been sent.
        req.destroy();
      }
    }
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
