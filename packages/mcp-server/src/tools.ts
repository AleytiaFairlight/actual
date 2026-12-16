import fs from 'node:fs/promises';

import * as api from '@actual-app/api';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';

import type { ActualClient } from './actual';
import { buildQuery } from './query-json';
import {
  isPdfBytes,
  parseStatementCsv,
  parseStatementFile,
  parseStatementPdf,
  resolveConfinedImportPath,
  STATEMENT_MAX_BYTES,
} from './statement-import';

export { STATEMENT_MAX_BYTES };

/**
 * Maximum decoded size of a budget import payload (C4). Budget exports
 * (zip files, incl. YNAB conversions) legitimately run far larger than a
 * statement, hence the larger cap than `STATEMENT_MAX_BYTES` (25 MiB,
 * defined in statement-import.ts and re-exported above).
 */
export const BUDGET_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Decodes a caller-supplied base64 payload with a size cap (C4). The
 * encoded length is checked before decoding (every 4 base64 chars encode
 * at most 3 bytes, so an over-long string proves the decoded payload is
 * over the cap) and the decoded length is checked again afterwards.
 */
export function decodeBase64Capped(
  base64: string,
  maxBytes: number,
  label = 'Payload',
): Buffer {
  const compact = base64.replace(/\s+/g, '');
  const maxBase64Length = Math.ceil(maxBytes / 3) * 4;
  if (compact.length > maxBase64Length) {
    throw new Error(`${label} exceeds the maximum size of ${maxBytes} bytes.`);
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length > maxBytes) {
    throw new Error(`${label} exceeds the maximum size of ${maxBytes} bytes.`);
  }
  return bytes;
}

/**
 * Every tool exposed by the MCP server. Read tools mirror the
 * `@actual-app/api` methods one-to-one; write tools additionally honor the
 * read-only mode flag.
 *
 * Amount conventions (shared with the rest of the Actual API): all amounts
 * are integers in minor units, e.g. ₱125.50 is `12550`. The
 * `amount_to_integer` and `integer_to_amount` tools convert both ways.
 */

type ToolOptions = {
  client: ActualClient;
  readonly: boolean;
};

function jsonText(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: jsonText(data) }] };
}

function fail(error: unknown): never {
  if (error instanceof Error) {
    throw new Error(error.message);
  }
  throw new Error(String(error));
}

type Handler<T> = (args: T) => unknown | Promise<unknown>;

/**
 * Wraps a tool handler with connection bootstrapping, read-only guards and
 * error normalization.
 */
function tool<T>(
  options: ToolOptions,
  handler: Handler<T>,
  { write = false }: { write?: boolean } = {},
) {
  return async (args: T) => {
    try {
      if (write && options.readonly) {
        throw new Error(
          'This server is running in read-only mode (ACTUAL_MCP_READONLY is set). Write tools are disabled.',
        );
      }
      await options.client.connect();
      return ok(await handler(args));
    } catch (error) {
      fail(error);
    }
  };
}

const recordShape = z.record(z.string(), z.unknown());
const idShape = z.string().describe('Entity id (UUID).');
const dateShape = z.string().describe('Date as YYYY-MM-DD.');
const monthShape = z
  .string()
  .describe('Budget month as YYYY-MM (e.g. "2026-12").');
const amountShape = z
  .number()
  .describe('Amount in integer minor units (₱125.50 → 12550).');

const accountIdShape = z
  .string()
  .describe('The Actual account id (UUID), not the external bank account id.');

function typeGuard<F extends (...args: never[]) => unknown>(value: unknown) {
  return value as Parameters<F>[0];
}

export function registerTools(server: McpServer, options: ToolOptions) {
  const guard = (write = false) => ({ write });

  // ---------------------------------------------------------------------
  // Session & budgets
  // ---------------------------------------------------------------------

  server.registerTool(
    'list_budgets',
    {
      description:
        'List all budget files. In local mode these are files in the data directory; in server mode these include files on the sync server.',
    },
    tool(options, async () => api.getBudgets()),
  );

  // `load_budget` switches the session to another budget. That is a
  // write-ish session mutation (and would escape an operator-pinned
  // ACTUAL_BUDGET_SYNC_ID), so it is guarded like the other write tools:
  // disabled in read-only mode.
  server.registerTool(
    'load_budget',
    {
      description:
        'Switch the session to another budget. In local mode pass a budget file id; in server mode pass a sync id.',
      inputSchema: z.object({
        budgetId: z.string().describe('Budget id to open.'),
      }),
    },
    tool(
      options,
      async ({ budgetId }) => api.loadBudget(budgetId),
      guard(true),
    ),
  );

  server.registerTool(
    'sync',
    {
      description:
        'Push local changes to the sync server (and pull remote ones). A no-op for purely local budgets.',
    },
    tool(options, async () => api.sync(), guard(true)),
  );

  server.registerTool(
    'get_server_version',
    {
      description: 'Get the version of the running Actual server (server mode).',
    },
    tool(options, async () => api.getServerVersion()),
  );

  server.registerTool(
    'export_budget',
    {
      description:
        'Export the currently loaded budget as a base64-encoded Actual .zip file.',
    },
    tool(options, async () => {
      const data = await api.exportBudget();
      return { zipBase64: Buffer.from(data).toString('base64') };
    }),
  );

  server.registerTool(
    'import_budget',
    {
      description:
        'Import a budget from an Actual .zip export or a YNAB4/YNAB5 export. Provide either a file path on the machine running this server or base64 content.',
      inputSchema: z.object({
        filepath: z
          .string()
          .optional()
          .describe('Path to the export file on the server machine.'),
        base64: z.string().optional().describe('Base64-encoded file contents.'),
        filename: z
          .string()
          .optional()
          .describe('File name, used to detect the export type.'),
        type: z
          .enum(['actual', 'ynab4', 'ynab5'])
          .optional()
          .describe('Export type; inferred from the filename when omitted.'),
      }),
    },
    tool(
      options,
      async ({ filepath, base64, filename, type }) => {
        if (filepath && base64) {
          throw new Error('Provide either `filepath` or `base64`, not both.');
        }
        if (!filepath && !base64) {
          throw new Error('Provide either `filepath` or `base64`.');
        }
        // `filepath` imports are confined to ACTUAL_MCP_IMPORT_DIR when
        // the operator sets it (see resolveConfinedImportPath); the
        // import_statement tool gets the same confinement via
        // parseStatementFile.
        const confinedFilepath = filepath
          ? await resolveConfinedImportPath(filepath)
          : undefined;
        if (confinedFilepath) {
          const stat = await fs.stat(confinedFilepath);
          if (stat.size > BUDGET_MAX_BYTES) {
            throw new Error(
              `Budget import file exceeds the maximum size of ${BUDGET_MAX_BYTES} bytes.`,
            );
          }
        }
        const result = await api.importBudget(
          confinedFilepath ??
            decodeBase64Capped(
              base64 as string,
              BUDGET_MAX_BYTES,
              'Budget import payload',
            ),
          { type, filename },
        );
        return result;
      },
      guard(true),
    ),
  );

  // ---------------------------------------------------------------------
  // Generic queries
  // ---------------------------------------------------------------------

  server.registerTool(
    'run_query',
    {
      description:
        'Run a read-only AQL query against the budget database. This is the escape hatch for any data not covered by the dedicated tools: accounts, transactions, categories, payees, schedules, rules, notes and more. See the AQL docs for the schema; `filter` supports operators like `$and`, `$or`, `$lt`, `$gte`.',
      inputSchema: z.object({
        query: z.object({
          table: z.string().describe('Table name to query.'),
          select: z
            .union([
              z.literal('*'),
              z.string(),
              z.array(z.union([z.string(), recordShape])),
            ])
            .optional(),
          filter: z
            .union([recordShape, z.array(recordShape)])
            .optional(),
          orderBy: z
            .union([z.string(), recordShape, z.array(z.union([z.string(), recordShape]))])
            .optional(),
          groupBy: z
            .union([z.string(), recordShape, z.array(z.union([z.string(), recordShape]))])
            .optional(),
          limit: z.number().int().positive().optional(),
          offset: z.number().int().nonnegative().optional(),
          calculate: z.union([z.string(), recordShape]).optional(),
          withDead: z.boolean().optional(),
          raw: z.boolean().optional(),
          options: recordShape.optional(),
        }),
      }),
    },
    tool(options, async ({ query }) =>
      // The server rehydrates the serialized query state, so the plain
      // JSON state our builder produces is accepted in place of a Query.
      api.aqlQuery(buildQuery(query) as never),
    ),
  );

  // ---------------------------------------------------------------------
  // Accounts
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_accounts',
    {
      description: 'List all accounts (including closed ones).',
    },
    tool(options, async () => api.getAccounts()),
  );

  server.registerTool(
    'get_account_balance',
    {
      description:
        'Get the balance of an account, optionally as of a cutoff date.',
      inputSchema: z.object({
        id: idShape,
        cutoff: z.string().optional().describe('Cutoff date (YYYY-MM-DD).'),
      }),
    },
    tool(options, async ({ id, cutoff }) =>
      api.getAccountBalance(id, cutoff ? new Date(cutoff) : undefined),
    ),
  );

  server.registerTool(
    'get_account_groups',
    {
      description: 'List account groups.',
    },
    tool(options, async () => api.getAccountGroups()),
  );

  server.registerTool(
    'create_account_group',
    {
      description: 'Create an account group.',
      inputSchema: z.object({ group: recordShape }),
    },
    tool(
      options,
      async ({ group }) =>
        api.createAccountGroup(
          group as Parameters<typeof api.createAccountGroup>[0],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'update_account_group',
    {
      description: 'Update an account group.',
      inputSchema: z.object({ id: idShape, fields: recordShape }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updateAccountGroup(
          id,
          fields as Parameters<typeof api.updateAccountGroup>[1],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_account_group',
    {
      description: 'Delete an account group.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deleteAccountGroup(id), guard(true)),
  );

  server.registerTool(
    'create_account',
    {
      description:
        'Create an account. `account` needs at least `name`, `type` (checking, savings, credit, cash, investment, mortgage, debt, other, loan, asset, liability, bank) and `offbudget` (0 = on-budget, 1 = off-budget). `initialBalance` is in integer minor units.',
      inputSchema: z.object({
        account: recordShape,
        initialBalance: amountShape.optional(),
      }),
    },
    tool(
      options,
      async ({ account, initialBalance }) =>
        api.createAccount(
          account as Parameters<typeof api.createAccount>[0],
          initialBalance,
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'update_account',
    {
      description: 'Update an account.',
      inputSchema: z.object({ id: idShape, fields: recordShape }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updateAccount(id, fields as Parameters<typeof api.updateAccount>[1]),
      guard(true),
    ),
  );

  server.registerTool(
    'close_account',
    {
      description:
        'Close an account, optionally transferring its balance to another account/category first.',
      inputSchema: z.object({
        id: idShape,
        transferAccountId: z.string().optional(),
        transferCategoryId: z.string().optional(),
      }),
    },
    tool(
      options,
      async ({ id, transferAccountId, transferCategoryId }) =>
        api.closeAccount(id, transferAccountId, transferCategoryId),
      guard(true),
    ),
  );

  server.registerTool(
    'reopen_account',
    {
      description: 'Reopen a closed account.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.reopenAccount(id), guard(true)),
  );

  server.registerTool(
    'delete_account',
    {
      description: 'Permanently delete an account and its transactions.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deleteAccount(id), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Transactions
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_transactions',
    {
      description:
        'List transactions for an account within a date range. Returns full transaction entities (amounts are integers in minor units).',
      inputSchema: z.object({
        accountId: accountIdShape,
        startDate: dateShape.optional(),
        endDate: dateShape.optional(),
      }),
    },
    tool(options, async ({ accountId, startDate, endDate }) =>
      api.getTransactions(
        accountId,
        startDate ?? '1970-01-01',
        endDate ?? '9999-12-31',
      ),
    ),
  );

  server.registerTool(
    'add_transactions',
    {
      description:
        'Add one or more transactions to an account. Each transaction needs `date` (YYYY-MM-DD) and `amount` (integer minor units); `payee_name` creates/resolves a payee by name, `payee` takes an existing payee id.',
      inputSchema: z.object({
        accountId: accountIdShape,
        transactions: z.array(recordShape).describe('Transaction objects.'),
        learnCategories: z
          .boolean()
          .optional()
          .describe('Learn categories from payees.'),
        runTransfers: z
          .boolean()
          .optional()
          .describe('Auto-detect transfers between accounts.'),
      }),
    },
    tool(
      options,
      async ({ accountId, transactions, learnCategories, runTransfers }) =>
        api.addTransactions(
          accountId,
          transactions as Parameters<typeof api.addTransactions>[1],
          { learnCategories, runTransfers },
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'import_transactions',
    {
      description:
        'Import transactions into an account with reconciliation (matching against existing transactions to avoid duplicates). Each transaction may include `imported_id` to deduplicate. Set `dryRun` to preview matches without importing.',
      inputSchema: z.object({
        accountId: accountIdShape,
        transactions: z.array(recordShape),
        defaultCleared: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      }),
    },
    tool(
      options,
      async ({ accountId, transactions, defaultCleared, dryRun }) =>
        api.importTransactions(
          accountId,
          transactions as Parameters<typeof api.importTransactions>[1],
          { defaultCleared, dryRun },
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'update_transaction',
    {
      description:
        'Update fields of an existing transaction (`date`, `amount`, `notes`, `cleared`, `category`, `payee`...).',
      inputSchema: z.object({
        id: idShape,
        fields: recordShape.describe('Fields to update.'),
      }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updateTransaction(
          id,
          fields as Parameters<typeof api.updateTransaction>[1],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_transaction',
    {
      description: 'Delete a transaction.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deleteTransaction(id), guard(true)),
  );

  server.registerTool(
    'merge_transactions',
    {
      description:
        'Merge two transactions into one (useful for duplicates from imports). The first id is kept, the second is merged into it.',
      inputSchema: z.object({
        ids: z.tuple([z.string(), z.string()]),
      }),
    },
    tool(options, async ({ ids }) => api.mergeTransactions(ids), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Categories
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_categories',
    {
      description: 'List all categories.',
      inputSchema: z.object({ hidden: z.boolean().optional() }),
    },
    tool(options, async ({ hidden }) => api.getCategories({ hidden })),
  );

  server.registerTool(
    'get_category_groups',
    {
      description: 'List all category groups.',
      inputSchema: z.object({ hidden: z.boolean().optional() }),
    },
    tool(options, async ({ hidden }) => api.getCategoryGroups({ hidden })),
  );

  server.registerTool(
    'create_category_group',
    {
      description: 'Create a category group.',
      inputSchema: z.object({ group: recordShape }),
    },
    tool(
      options,
      async ({ group }) =>
        api.createCategoryGroup(
          group as Parameters<typeof api.createCategoryGroup>[0],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'update_category_group',
    {
      description: 'Update a category group.',
      inputSchema: z.object({ id: idShape, fields: recordShape }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updateCategoryGroup(
          id,
          fields as Parameters<typeof api.updateCategoryGroup>[1],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_category_group',
    {
      description:
        'Delete a category group, optionally moving its categories to another group.',
      inputSchema: z.object({
        id: idShape,
        transferCategoryId: z.string().optional(),
      }),
    },
    tool(
      options,
      async ({ id, transferCategoryId }) =>
        api.deleteCategoryGroup(id, transferCategoryId),
      guard(true),
    ),
  );

  server.registerTool(
    'create_category',
    {
      description:
        'Create a category. Needs `name`, `group_id` (its category group) and `is_income` (0/1).',
      inputSchema: z.object({ category: recordShape }),
    },
    tool(
      options,
      async ({ category }) =>
        api.createCategory(category as Parameters<typeof api.createCategory>[0]),
      guard(true),
    ),
  );

  server.registerTool(
    'update_category',
    {
      description: 'Update a category.',
      inputSchema: z.object({ id: idShape, fields: recordShape }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updateCategory(id, fields as Parameters<typeof api.updateCategory>[1]),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_category',
    {
      description:
        'Delete a category, optionally transferring its transactions to another category.',
      inputSchema: z.object({
        id: idShape,
        transferCategoryId: z.string().optional(),
      }),
    },
    tool(
      options,
      async ({ id, transferCategoryId }) =>
        api.deleteCategory(id, transferCategoryId),
      guard(true),
    ),
  );

  // ---------------------------------------------------------------------
  // Payees
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_payees',
    {
      description: 'List all payees.',
    },
    tool(options, async () => api.getPayees()),
  );

  server.registerTool(
    'get_common_payees',
    {
      description: 'List payees used across all accounts (transfers, etc.).',
    },
    tool(options, async () => api.getCommonPayees()),
  );

  server.registerTool(
    'create_payee',
    {
      description: 'Create a payee. Needs `name`; `transfer_acct` marks a transfer payee.',
      inputSchema: z.object({ payee: recordShape }),
    },
    tool(
      options,
      async ({ payee }) =>
        api.createPayee(payee as Parameters<typeof api.createPayee>[0]),
      guard(true),
    ),
  );

  server.registerTool(
    'update_payee',
    {
      description: 'Update a payee.',
      inputSchema: z.object({ id: idShape, fields: recordShape }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updatePayee(id, fields as Parameters<typeof api.updatePayee>[1]),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_payee',
    {
      description: 'Delete a payee.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deletePayee(id), guard(true)),
  );

  server.registerTool(
    'merge_payees',
    {
      description:
        'Merge one or more payees into a target payee (their transactions are reassigned).',
      inputSchema: z.object({
        targetId: z.string(),
        mergeIds: z.array(z.string()),
      }),
    },
    tool(
      options,
      async ({ targetId, mergeIds }) => api.mergePayees(targetId, mergeIds),
      guard(true),
    ),
  );

  // ---------------------------------------------------------------------
  // Rules
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_rules',
    {
      description: 'List all transaction rules.',
    },
    tool(options, async () => api.getRules()),
  );

  server.registerTool(
    'get_payee_rules',
    {
      description: 'List rules that apply to a payee.',
      inputSchema: z.object({ payeeId: z.string() }),
    },
    tool(options, async ({ payeeId }) => api.getPayeeRules(payeeId)),
  );

  server.registerTool(
    'create_rule',
    {
      description:
        'Create a rule. Needs `stage` ("pre" or "post"), `conditions` and `actions`. See the Actual API docs for the rule schema.',
      inputSchema: z.object({ rule: recordShape }),
    },
    tool(
      options,
      async ({ rule }) =>
        api.createRule(rule as Parameters<typeof api.createRule>[0]),
      guard(true),
    ),
  );

  server.registerTool(
    'update_rule',
    {
      description: 'Update a rule (pass the full rule object).',
      inputSchema: z.object({ rule: recordShape }),
    },
    tool(
      options,
      async ({ rule }) =>
        api.updateRule(rule as Parameters<typeof api.updateRule>[0]),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_rule',
    {
      description: 'Delete a rule.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deleteRule(id), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Schedules
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_schedules',
    {
      description: 'List all schedules (recurring transactions).',
    },
    tool(options, async () => api.getSchedules()),
  );

  server.registerTool(
    'get_schedule_dates',
    {
      description:
        'Compute the next occurrences of a schedule rule (the `date` object of a schedule).',
      inputSchema: z.object({
        date: recordShape.describe('Schedule date/rule object.'),
        start: z.string().optional(),
        end: z.string().optional(),
        count: z.number().int().positive().optional(),
      }),
    },
    tool(options, async ({ date, start, end, count }) =>
      api.getScheduleDates(
        typeGuard<typeof api.getScheduleDates>(date),
        { start, end, count },
      ),
    ),
  );

  server.registerTool(
    'create_schedule',
    {
      description:
        'Create a schedule. Needs `account`, `amount`, `payee`, and a date rule (`date`), e.g. `{ "frequency": "monthly", "patterns": [...], "skipWeekend": false }`.',
      inputSchema: z.object({ schedule: recordShape }),
    },
    tool(
      options,
      async ({ schedule }) =>
        api.createSchedule(schedule as Parameters<typeof api.createSchedule>[0]),
      guard(true),
    ),
  );

  server.registerTool(
    'update_schedule',
    {
      description: 'Update a schedule.',
      inputSchema: z.object({
        id: idShape,
        fields: recordShape,
        resetNextDate: z.boolean().optional(),
      }),
    },
    tool(
      options,
      async ({ id, fields, resetNextDate }) =>
        api.updateSchedule(
          id,
          fields as Parameters<typeof api.updateSchedule>[1],
          resetNextDate,
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_schedule',
    {
      description: 'Delete a schedule.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deleteSchedule(id), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Tags
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_tags',
    {
      description: 'List all tags.',
    },
    tool(options, async () => api.getTags()),
  );

  server.registerTool(
    'create_tag',
    {
      description: 'Create a tag. Needs `name`.',
      inputSchema: z.object({ tag: recordShape }),
    },
    tool(
      options,
      async ({ tag }) =>
        api.createTag(tag as Parameters<typeof api.createTag>[0]),
      guard(true),
    ),
  );

  server.registerTool(
    'update_tag',
    {
      description: 'Update a tag.',
      inputSchema: z.object({ id: idShape, fields: recordShape }),
    },
    tool(
      options,
      async ({ id, fields }) =>
        api.updateTag(id, fields as Parameters<typeof api.updateTag>[1]),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_tag',
    {
      description: 'Delete a tag.',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.deleteTag(id), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Budgets
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_budget_months',
    {
      description: 'List the months that have budget data.',
    },
    tool(options, async () => api.getBudgetMonths()),
  );

  server.registerTool(
    'get_budget_month',
    {
      description:
        'Get the budget for a month: budgeted, spent, balance and to-budget amounts per category.',
      inputSchema: z.object({ month: monthShape }),
    },
    tool(options, async ({ month }) => api.getBudgetMonth(month)),
  );

  server.registerTool(
    'set_budget_amount',
    {
      description: 'Set the budgeted amount for a category in a month.',
      inputSchema: z.object({
        month: monthShape,
        categoryId: z.string(),
        amount: amountShape,
      }),
    },
    tool(
      options,
      async ({ month, categoryId, amount }) =>
        api.setBudgetAmount(month, categoryId, amount),
      guard(true),
    ),
  );

  server.registerTool(
    'set_budget_carryover',
    {
      description: 'Set whether a category carries over unused budget to the next month.',
      inputSchema: z.object({
        month: monthShape,
        categoryId: z.string(),
        flag: z.boolean(),
      }),
    },
    tool(
      options,
      async ({ month, categoryId, flag }) =>
        api.setBudgetCarryover(month, categoryId, flag),
      guard(true),
    ),
  );

  server.registerTool(
    'apply_category_template',
    {
      description:
        'Apply the monthly template of a category to a month, creating template-amount budget entries.',
      inputSchema: z.object({ month: monthShape, categoryId: z.string() }),
    },
    tool(
      options,
      async ({ month, categoryId }) =>
        api.applyCategoryTemplate(month, categoryId),
      guard(true),
    ),
  );

  server.registerTool(
    'get_category_template_amount',
    {
      description:
        'Get the amount a category template would budget for a month.',
      inputSchema: z.object({ month: monthShape, categoryId: z.string() }),
    },
    tool(options, async ({ month, categoryId }) =>
      api.getCategoryTemplateAmount(month, categoryId),
    ),
  );

  server.registerTool(
    'hold_budget_for_next_month',
    {
      description: 'Hold budget money from one month to the next.',
      inputSchema: z.object({ month: monthShape, amount: amountShape }),
    },
    tool(
      options,
      async ({ month, amount }) => api.holdBudgetForNextMonth(month, amount),
      guard(true),
    ),
  );

  server.registerTool(
    'reset_budget_hold',
    {
      description: 'Reset the budget hold for a month.',
      inputSchema: z.object({ month: monthShape }),
    },
    tool(options, async ({ month }) => api.resetBudgetHold(month), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Notes
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_note',
    {
      description: 'Get the note attached to a transaction (by transaction id).',
      inputSchema: z.object({ id: idShape }),
    },
    tool(options, async ({ id }) => api.getNote(id)),
  );

  server.registerTool(
    'update_note',
    {
      description:
        'Set (or clear, with an empty string) the note attached to a transaction.',
      inputSchema: z.object({ id: idShape, note: z.string() }),
    },
    tool(options, async ({ id, note }) => api.updateNote(id, note), guard(true)),
  );

  // ---------------------------------------------------------------------
  // Preferences, dashboard, automations
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_preferences',
    {
      description:
        'Read budget preferences (number format, currency, locale...).',
    },
    tool(options, async () => api.getPreferences()),
  );

  server.registerTool(
    'set_preference',
    {
      description: 'Set a budget preference by id.',
      inputSchema: z.object({
        id: z.string(),
        value: z.unknown(),
      }),
    },
    tool(options, async ({ id, value }) => api.setPreference(id as never, value as never), guard(true)),
  );

  server.registerTool(
    'get_dashboard_pages',
    {
      description: 'List dashboard pages.',
    },
    tool(options, async () => api.getDashboardPages()),
  );

  server.registerTool(
    'get_dashboard_widgets',
    {
      description: 'List dashboard widgets, optionally for one page.',
      inputSchema: z.object({ pageId: z.string().optional() }),
    },
    tool(options, async ({ pageId }) => api.getDashboardWidgets(pageId)),
  );

  server.registerTool(
    'create_dashboard_page',
    {
      description: 'Create a dashboard page.',
      inputSchema: z.object({ name: z.string() }),
    },
    tool(options, async ({ name }) => api.createDashboardPage(name), guard(true)),
  );

  server.registerTool(
    'rename_dashboard_page',
    {
      description: 'Rename a dashboard page.',
      inputSchema: z.object({ id: z.string(), name: z.string() }),
    },
    tool(
      options,
      async ({ id, name }) => api.renameDashboardPage(id, name),
      guard(true),
    ),
  );

  server.registerTool(
    'delete_dashboard_page',
    {
      description: 'Delete a dashboard page.',
      inputSchema: z.object({ id: z.string() }),
    },
    tool(options, async ({ id }) => api.deleteDashboardPage(id), guard(true)),
  );

  server.registerTool(
    'reset_dashboard',
    {
      description: 'Reset a dashboard page to its default widgets.',
      inputSchema: z.object({ id: z.string() }),
    },
    tool(options, async ({ id }) => api.resetDashboard(id), guard(true)),
  );

  server.registerTool(
    'get_category_automations',
    {
      description: 'Get the automation schedule of a category.',
      inputSchema: z.object({ categoryId: z.string() }),
    },
    tool(options, async ({ categoryId }) =>
      api.getCategoryAutomations(categoryId),
    ),
  );

  server.registerTool(
    'set_category_automations',
    {
      description: 'Set the automation schedule of a category.',
      inputSchema: z.object({
        categoryId: z.string(),
        automations: z.array(recordShape),
      }),
    },
    tool(
      options,
      async ({ categoryId, automations }) =>
        api.setCategoryAutomations(
          categoryId,
          automations as Parameters<typeof api.setCategoryAutomations>[1],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'get_category_automation_cleanup',
    {
      description: 'Get the automation cleanup rules of a category.',
      inputSchema: z.object({ categoryId: z.string() }),
    },
    tool(options, async ({ categoryId }) =>
      api.getCategoryAutomationCleanup(categoryId),
    ),
  );

  server.registerTool(
    'set_category_automation_cleanup',
    {
      description: 'Set the automation cleanup rules of a category.',
      inputSchema: z.object({
        categoryId: z.string(),
        cleanup: z.array(recordShape),
      }),
    },
    tool(
      options,
      async ({ categoryId, cleanup }) =>
        api.setCategoryAutomationCleanup(
          categoryId,
          cleanup as Parameters<typeof api.setCategoryAutomationCleanup>[1],
        ),
      guard(true),
    ),
  );

  server.registerTool(
    'get_automation_cleanup_groups',
    {
      description: 'List automation cleanup groups.',
    },
    tool(options, async () => api.getAutomationCleanupGroups()),
  );

  server.registerTool(
    'create_automation_cleanup_group',
    {
      description: 'Create an automation cleanup group.',
      inputSchema: z.object({ name: z.string() }),
    },
    tool(
      options,
      async ({ name }) => api.createAutomationCleanupGroup(name),
      guard(true),
    ),
  );

  // ---------------------------------------------------------------------
  // Lookups & helpers
  // ---------------------------------------------------------------------

  server.registerTool(
    'get_id_by_name',
    {
      description:
        'Look up an entity id by name. Useful before calling tools that need ids.',
      inputSchema: z.object({
        type: z.enum(['accounts', 'schedules', 'categories', 'payees']),
        name: z.string(),
      }),
    },
    tool(options, async ({ type, name }) => api.getIDByName(type, name)),
  );

  server.registerTool(
    'amount_to_integer',
    {
      description:
        'Convert a decimal amount (e.g. 125.5) to Actual integer minor units (12550).',
      inputSchema: z.object({ amount: z.number() }),
    },
    tool(options, async ({ amount }) => api.utils.amountToInteger(amount)),
  );

  server.registerTool(
    'integer_to_amount',
    {
      description:
        'Convert Actual integer minor units (12550) back to a decimal amount (125.5).',
      inputSchema: z.object({ amount: z.number().int() }),
    },
    tool(options, async ({ amount }) => api.utils.integerToAmount(amount)),
  );

  // ---------------------------------------------------------------------
  // Bank sync
  // ---------------------------------------------------------------------

  server.registerTool(
    'run_bank_sync',
    {
      description:
        'Run bank sync for one linked account, or for all linked accounts when no account id is given. Returns the ids of the transactions that were added or updated.',
      inputSchema: z.object({
        accountId: z.string().optional(),
      }),
    },
    tool(
      options,
      async ({ accountId }) =>
        accountId ? api.runBankSync({ accountId }) : api.runBankSync(),
      guard(true),
    ),
  );

  // ---------------------------------------------------------------------
  // Statement import (GoTyme / GCash / Maya & generic CSV)
  // ---------------------------------------------------------------------

  server.registerTool(
    'import_statement',
    {
      description:
        'Import a CSV bank/wallet statement into an account. Built-in presets for GoTyme, GCash and Maya exports (`format`), plus a generic mapping for any other CSV. Set `dryRun` to preview the parsed transactions and matching without importing.',
      inputSchema: z.object({
        accountId: accountIdShape,
        filepath: z
          .string()
          .optional()
          .describe('Path to the CSV file on the machine running this server.'),
        base64: z
          .string()
          .optional()
          .describe('Base64-encoded CSV contents (alternative to filepath).'),
        format: z
          .enum([
            'auto',
            'gcash',
            'gotyme',
            'maya',
            'generic',
            'gotyme-pdf',
            'maya-savings-pdf',
            'maya-creditcard-pdf',
          ])
          .optional()
          .describe(
            'Statement format. "auto" detects it; PDF formats parse GoTyme, Maya Savings and Maya Credit Card e-statements (also auto-detected).',
          ),
        delimiter: z.string().optional(),
        skipStartLines: z.number().int().nonnegative().optional(),
        skipEndLines: z.number().int().nonnegative().optional(),
        dateColumn: z.string().optional(),
        dateFormat: z
          .enum(['yyyy-MM-dd', 'yyyy/MM/dd', 'dd/MM/yyyy', 'dd-MM-yyyy', 'MM/dd/yyyy', 'MM-dd-yyyy'])
          .optional(),
        payeeColumn: z.string().optional(),
        notesColumn: z.string().optional(),
        debitColumn: z.string().optional(),
        creditColumn: z.string().optional(),
        amountColumn: z.string().optional(),
        referenceColumn: z.string().optional(),
        defaultCleared: z.boolean().optional(),
        dryRun: z.boolean().optional(),
      }),
    },
    tool(
      options,
      async ({
        accountId,
        filepath,
        base64,
        format,
        delimiter,
        skipStartLines,
        skipEndLines,
        dateColumn,
        dateFormat,
        payeeColumn,
        notesColumn,
        debitColumn,
        creditColumn,
        amountColumn,
        referenceColumn,
        defaultCleared,
        dryRun,
      }) => {
        if (filepath && base64) {
          throw new Error('Provide either `filepath` or `base64`, not both.');
        }
        if (!filepath && !base64) {
          throw new Error('Provide either `filepath` or `base64`.');
        }

        const mapping = {
          delimiter,
          skipStartLines,
          skipEndLines,
          dateColumn,
          dateFormat,
          payeeColumn,
          notesColumn,
          debitColumn,
          creditColumn,
          amountColumn,
          referenceColumn,
        };

        const parsed = filepath
          ? await parseStatementFile(filepath, { format, ...mapping })
          : await (async () => {
              const bytes = decodeBase64Capped(
                base64 as string,
                STATEMENT_MAX_BYTES,
                'Statement payload',
              );
              if (isPdfBytes(bytes)) {
                return parseStatementPdf(bytes);
              }
              return parseStatementCsv(bytes.toString('utf-8'), {
                format,
                ...mapping,
              });
            })();

        const toImport = parsed.transactions.map(transaction => ({
          account: accountId,
          date: transaction.date,
          amount: transaction.amount,
          payee_name: transaction.payee_name ?? undefined,
          imported_payee: transaction.imported_payee ?? undefined,
          notes: transaction.notes ?? undefined,
          imported_id: transaction.imported_id ?? undefined,
          cleared: defaultCleared ?? true,
        }));

        if (dryRun) {
          // Parse + a write-free reconciliation preview, so callers can see
          // exactly which existing transactions would be matched/merged.
          const preview = await api.importTransactions(accountId, toImport, {
            defaultCleared,
            dryRun: true,
          });
          return {
            format: parsed.format,
            statement: 'statement' in parsed ? parsed.statement : undefined,
            parsedTransactions: parsed.transactions,
            preview,
          };
        }

        const result = await api.importTransactions(accountId, toImport, {
          defaultCleared,
          dryRun: false,
        });

        return { format: parsed.format, ...result };
      },
      guard(true),
    ),
  );
}
