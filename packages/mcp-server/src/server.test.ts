import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ActualClient, getConnectionConfigFromEnv } from './actual';
import { createActualMcpServer } from './server';
import {
  BUDGET_MAX_BYTES,
  decodeBase64Capped,
  STATEMENT_MAX_BYTES,
} from './tools';

declare global {
  var IS_TESTING: boolean;
}

// Running from source (the `development` export condition), loot-core's fs
// module resolves migrations and the default database relative to its own
// directory; point it at the loot-core package root like the api tests do.
vi.mock('../../loot-core/src/platform/server/fs/index.api', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const pathMod = await import('path');
  const lootCoreRoot = pathMod.join(import.meta.dirname, '..', '..', 'loot-core');
  return {
    ...actual,
    migrationsPath: pathMod.join(lootCoreRoot, 'migrations'),
    bundledDatabasePath: pathMod.join(lootCoreRoot, 'default-db.sqlite'),
    demoBudgetPath: pathMod.join(lootCoreRoot, 'demo-budget'),
  };
});

const BUDGET_TEMPLATE = path.join(
  import.meta.dirname,
  '..',
  '..',
  'loot-core',
  'src',
  'mocks',
  'files',
  'default-budget-template',
);

let dataDir: string;
let client: ActualClient;
let mcpClient: Client;
let readonlyClient: Client;

async function copyBudgetTemplate(name: string): Promise<void> {
  const budgetPath = path.join(dataDir, name);
  await fs.mkdir(budgetPath, { recursive: true });
  await fs.copyFile(
    path.join(BUDGET_TEMPLATE, 'metadata.json'),
    path.join(budgetPath, 'metadata.json'),
  );
  await fs.copyFile(
    path.join(BUDGET_TEMPLATE, 'db.sqlite'),
    path.join(budgetPath, 'db.sqlite'),
  );
}

async function startServer(readonly: boolean): Promise<{
  mcpClient: Client;
  actual: ActualClient;
}> {
  const actual = new ActualClient(
    getConnectionConfigFromEnv({ ACTUAL_DATA_DIR: dataDir }),
  );
  const server = createActualMcpServer(actual, { readonly });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const mcpClient = new Client(
    { name: 'mcp-server-tests', version: '1.0.0' },
    { capabilities: {} },
  );
  await mcpClient.connect(clientTransport);
  return { mcpClient, actual };
}

async function callTool(
  mcp: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result: CallToolResult = (await mcp.callTool({
    name,
    arguments: args,
  })) as CallToolResult;
  const text = (result.content ?? [])
    .filter(item => item.type === 'text')
    .map(item => (item as { text: string }).text)
    .join('\n');
  return { isError: result.isError ?? false, text };
}

beforeAll(async () => {
  globalThis.IS_TESTING = true;
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'actual-mcp-test-'));
  await copyBudgetTemplate('test-budget');

  ({ mcpClient, actual: client } = await startServer(false));
  ({ mcpClient: readonlyClient } = await startServer(true));
});

afterAll(async () => {
  await mcpClient.close();
  await readonlyClient.close();
  await client.disconnect();
  globalThis.IS_TESTING = false;
  await fs.rm(dataDir, { recursive: true, force: true });
});

describe('MCP server', () => {
  it('registers a full read/write tool set', async () => {
    const { tools } = await mcpClient.listTools();
    const names = tools.map(tool => tool.name);

    expect(tools.length).toBeGreaterThan(50);
    for (const expected of [
      'get_accounts',
      'create_account',
      'get_transactions',
      'add_transactions',
      'get_budget_month',
      'set_budget_amount',
      'run_query',
      'import_statement',
      'run_bank_sync',
      'load_budget',
      'sync',
      'import_budget',
    ]) {
      expect(names).toContain(expected);
    }
  });

  it('reads and writes through the tools', async () => {
    // Create an account with an opening balance (integer minor units).
    const created = await callTool(mcpClient, 'create_account', {
      account: { name: 'GoTyme', type: 'checking', offbudget: 0 },
      initialBalance: 12550,
    });
    expect(created.isError).toBe(false);
    const account = JSON.parse(created.text);

    // It shows up in the account list.
    const list = await callTool(mcpClient, 'get_accounts', {});
    const accounts = JSON.parse(list.text) as Array<{ name: string }>;
    expect(accounts.some(a => a.name === 'GoTyme')).toBe(true);

    // Add a transaction.
    const added = await callTool(mcpClient, 'add_transactions', {
      accountId: account,
      transactions: [
        {
          date: '2026-12-01',
          amount: -2550,
          payee_name: 'Jollibee',
          notes: 'lunch',
        },
      ],
      runTransfers: true,
    });
    expect(added.isError).toBe(false);

    // Read it back.
    const transactions = await callTool(mcpClient, 'get_transactions', {
      accountId: account,
    });
    const rows = JSON.parse(transactions.text) as Array<{
      date: string;
      amount: number;
    }>;
    expect(rows.some(r => r.date === '2026-12-01' && r.amount === -2550)).toBe(
      true,
    );
  });

  it('runs generic AQL queries', async () => {
    const result = await callTool(mcpClient, 'run_query', {
      query: {
        table: 'transactions',
        calculate: { $sum: '$amount' },
      },
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('"data"');
  });

  it('parses a GCash statement in dry-run mode', async () => {
    const result = await callTool(mcpClient, 'import_statement', {
      accountId: 'does-not-matter',
      base64: Buffer.from(
        [
          'Date,Reference ID,Transaction Type,Description,Debit,Credit',
          '2026-12-02,REF9,Cash In,Salary,,"10,000.00"',
        ].join('\n'),
      ).toString('base64'),
      format: 'gcash',
      dryRun: true,
    });
    expect(result.isError).toBe(false);
    const preview = JSON.parse(result.text) as {
      parsedTransactions: Array<{ date: string; amount: number }>;
    };
    expect(preview.parsedTransactions).toHaveLength(1);
    expect(preview.parsedTransactions[0].date).toBe('2026-12-02');
    expect(preview.parsedTransactions[0].amount).toBe(1000000);
  });

  it('disables write tools in read-only mode', async () => {
    const result = await callTool(readonlyClient, 'create_account', {
      account: { name: 'Blocked', type: 'checking', offbudget: 0 },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('read-only');
  });

  it('disables session/write tools in read-only mode (C2)', async () => {
    const guarded: Array<[string, Record<string, unknown>]> = [
      ['load_budget', { budgetId: 'some-budget-id' }],
      ['sync', {}],
      [
        'import_budget',
        { base64: Buffer.from('not-a-budget').toString('base64') },
      ],
      ['run_bank_sync', {}],
    ];
    for (const [name, args] of guarded) {
      const result = await callTool(readonlyClient, name, args);
      expect(result.isError, `${name} should be blocked`).toBe(true);
      expect(result.text, `${name} should explain read-only`).toContain(
        'read-only',
      );
    }
  });

  it('caps base64 import payload sizes (C4)', () => {
    expect(STATEMENT_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(BUDGET_MAX_BYTES).toBe(200 * 1024 * 1024);

    const hello = Buffer.from('hello').toString('base64');
    expect(decodeBase64Capped(hello, 1024).toString()).toBe('hello');

    const atCap = Buffer.alloc(1024, 0x62).toString('base64');
    expect(decodeBase64Capped(atCap, 1024).length).toBe(1024);

    const oversized = Buffer.alloc(2048, 0x61).toString('base64');
    expect(() =>
      decodeBase64Capped(oversized, 1024, 'Statement payload'),
    ).toThrow('Statement payload exceeds the maximum size of 1024 bytes.');
    expect(() =>
      decodeBase64Capped(oversized, 1024, 'Budget import payload'),
    ).toThrow('Budget import payload exceeds the maximum size of 1024 bytes.');
  });
});
