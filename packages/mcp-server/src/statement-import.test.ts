import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  mayaSavingsToTransactions,
  parseStatementCsv,
  parseStatementFile,
  resolveConfinedImportPath,
  resolveMapping,
  STATEMENT_MAX_BYTES,
  STATEMENT_MAX_RECORD_BYTES,
  STATEMENT_MAX_ROWS,
} from './statement-import';

function errorMessageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected function to throw');
}

describe('parseStatementCsv', () => {
  it('parses a GCash transaction history CSV', () => {
    const csv = [
      'Date,Reference ID,Transaction Type,Description,Debit,Credit',
      '2026-01-05 10:23:45,REF001,Cash In,Payroll,,"1,500.00"',
      '2026-01-06,REF002,Buy Load,Grocery,250.50,',
    ].join('\n');

    const { transactions, format } = parseStatementCsv(csv, {
      format: 'gcash',
    });

    expect(format).toBe('gcash');
    expect(transactions).toHaveLength(2);

    expect(transactions[0]).toEqual({
      date: '2026-01-05',
      amount: 150000,
      payee_name: 'Payroll',
      imported_payee: 'Payroll',
      notes: 'Cash In',
      imported_id: 'REF001',
    });

    expect(transactions[1]).toEqual({
      date: '2026-01-06',
      amount: -25050,
      payee_name: 'Grocery',
      imported_payee: 'Grocery',
      notes: 'Buy Load',
      imported_id: 'REF002',
    });
  });

  it('detects the format from the header', () => {
    const csv = [
      'Date,Reference ID,Transaction Type,Description,Debit,Credit',
      '2026-01-05,REF001,Cash In,Payroll,,"1,500.00"',
    ].join('\n');

    const { transactions, format } = parseStatementCsv(csv, {
      format: 'auto',
    });

    expect(format).toBe('gcash');
    expect(transactions[0].amount).toBe(150000);
  });

  it('skips leading title and footer lines before header detection', () => {
    const csv = [
      'GoTyme Bank',
      'Account: 1234',
      'Date,Amount',
      '2026-02-01,-42.50',
      '2026-02-02,7.25',
      'Total Balance',
    ].join('\n');

    const { transactions } = parseStatementCsv(csv, {
      format: 'generic',
      amountColumn: 'Amount',
      skipStartLines: 2,
      skipEndLines: 1,
    });

    expect(transactions).toHaveLength(2);
    expect(transactions[0].amount).toBe(-4250);
    expect(transactions[1].amount).toBe(725);
  });

  it('parses dates in dd/MM/yyyy format', () => {
    const csv = ['Date,Amount', '05/02/2026,-42.50'].join('\n');

    const { transactions } = parseStatementCsv(csv, {
      format: 'generic',
      amountColumn: 'Amount',
      dateFormat: 'dd/MM/yyyy',
    });

    expect(transactions[0].date).toBe('2026-02-05');
  });

  it('prefers a signed amount column over debit/credit columns', () => {
    const csv = [
      'Date,Debit,Credit,Amount',
      '2026-03-01,10.00,,+15.00',
    ].join('\n');

    const { transactions } = parseStatementCsv(csv, {
      format: 'generic',
      amountColumn: 'Amount',
    });

    expect(transactions[0].amount).toBe(1500);
  });

  it('throws a helpful error when no date column can be found', () => {
    const csv = ['Foo,Bar', '1,2'].join('\n');

    expect(() =>
      parseStatementCsv(csv, { format: 'generic', amountColumn: 'Foo' }),
    ).toThrow(/date column/);
  });
});

describe('resolveMapping', () => {
  it('applies preset defaults with per-call overrides', () => {
    const { mapping } = resolveMapping(
      'gcash',
      ['Date', 'Reference ID', 'Description'],
      { payeeColumn: 'Custom' },
    );

    expect(mapping.dateColumn).toBe('Date');
    expect(mapping.payeeColumn).toBe('Custom');
  });

  it('falls back to generic for unknown headers', () => {
    const { format, mapping } = resolveMapping('auto', ['A', 'B']);
    expect(format).toBe('generic');
    expect(mapping.dateColumn).toBeUndefined();
  });
});

describe('parse errors do not echo file contents (C3)', () => {
  it('does not include the CSV header in column errors', () => {
    const noDate = errorMessageOf(() =>
      parseStatementCsv(['SecretColA,SecretColB', '1,2'].join('\n'), {
        format: 'generic',
        amountColumn: 'SecretColA',
      }),
    );
    expect(noDate).toMatch(/date column/);
    expect(noDate).not.toContain('SecretColA');
    expect(noDate).not.toContain('SecretColB');

    const noAmount = errorMessageOf(() =>
      parseStatementCsv(['Date,SecretAmt', '2026-01-01,12.00'].join('\n'), {
        format: 'generic',
      }),
    );
    expect(noAmount).toMatch(/amount columns/);
    expect(noAmount).not.toContain('SecretAmt');
  });

  it('does not include the offending date value in date errors', () => {
    const message = errorMessageOf(() =>
      parseStatementCsv(
        ['Date,Amount', 'SECRETDATEVALUE,-1.00'].join('\n'),
        {
          format: 'generic',
          amountColumn: 'Amount',
          dateFormat: 'yyyy-MM-dd',
        },
      ),
    );
    expect(message).toMatch(/parse date/);
    expect(message).not.toContain('SECRETDATEVALUE');
  });

  it('does not include row details or balances in Maya mismatch errors', () => {
    const message = errorMessageOf(() =>
      mayaSavingsToTransactions({
        accountLast4: '1234',
        accountNumber: null,
        statementDate: '2026-01-31',
        period: null,
        openingBalance: 0,
        closingBalance: null,
        transactions: [
          {
            date: '2026-01-05',
            details: 'SECRET PAYEE DETAILS',
            amount: 10,
            referenceId: null,
            runningBalance: 999,
          },
        ],
      }),
    );
    expect(message).toMatch(/running-balance mismatch/);
    expect(message).not.toContain('SECRET PAYEE DETAILS');
    expect(message).not.toContain('999');
  });
});

describe('resolveConfinedImportPath (C3)', () => {
  it('allows any path when ACTUAL_MCP_IMPORT_DIR is unset', async () => {
    const previous = process.env.ACTUAL_MCP_IMPORT_DIR;
    delete process.env.ACTUAL_MCP_IMPORT_DIR;
    try {
      await expect(
        resolveConfinedImportPath('/definitely/outside/statement.csv'),
      ).resolves.toBe('/definitely/outside/statement.csv');
      // An empty value is treated as unset too.
      await expect(
        resolveConfinedImportPath('/definitely/outside/statement.csv', ''),
      ).resolves.toBe('/definitely/outside/statement.csv');
    } finally {
      if (previous !== undefined) {
        process.env.ACTUAL_MCP_IMPORT_DIR = previous;
      }
    }
  });

  it('confines paths to the import dir and resolves symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-import-'));
    try {
      const importDir = path.join(root, 'imports');
      const outsideDir = path.join(root, 'outside');
      await fs.mkdir(importDir);
      await fs.mkdir(outsideDir);
      const insideFile = path.join(importDir, 'statement.csv');
      const outsideFile = path.join(outsideDir, 'secret.csv');
      await fs.writeFile(insideFile, 'Date,Amount\n2026-01-01,1.00\n');
      await fs.writeFile(outsideFile, 'Date,Amount\n2026-01-01,2.00\n');
      const linkFile = path.join(importDir, 'link.csv');
      await fs.symlink(outsideFile, linkFile);

      await expect(
        resolveConfinedImportPath(insideFile, importDir),
      ).resolves.toBe(await fs.realpath(insideFile));
      await expect(
        resolveConfinedImportPath(outsideFile, importDir),
      ).rejects.toThrow(/ACTUAL_MCP_IMPORT_DIR/);
      await expect(
        resolveConfinedImportPath(linkFile, importDir),
      ).rejects.toThrow(/ACTUAL_MCP_IMPORT_DIR/);
      await expect(
        resolveConfinedImportPath(
          path.join(importDir, '..', 'outside', 'secret.csv'),
          importDir,
        ),
      ).rejects.toThrow(/ACTUAL_MCP_IMPORT_DIR/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('parseStatementFile honours ACTUAL_MCP_IMPORT_DIR from the env', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-import-'));
    const previous = process.env.ACTUAL_MCP_IMPORT_DIR;
    try {
      const importDir = path.join(root, 'imports');
      const outsideDir = path.join(root, 'outside');
      await fs.mkdir(importDir);
      await fs.mkdir(outsideDir);
      const insideFile = path.join(importDir, 'statement.csv');
      const outsideFile = path.join(outsideDir, 'statement.csv');
      const csv = 'Date,Amount\n2026-01-01,1.00\n';
      await fs.writeFile(insideFile, csv);
      await fs.writeFile(outsideFile, csv);

      process.env.ACTUAL_MCP_IMPORT_DIR = importDir;
      const parsed = await parseStatementFile(insideFile, {
        format: 'generic',
        amountColumn: 'Amount',
      });
      expect(parsed.transactions).toHaveLength(1);
      await expect(parseStatementFile(outsideFile)).rejects.toThrow(
        /ACTUAL_MCP_IMPORT_DIR/,
      );
    } finally {
      if (previous === undefined) {
        delete process.env.ACTUAL_MCP_IMPORT_DIR;
      } else {
        process.env.ACTUAL_MCP_IMPORT_DIR = previous;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('statement size caps (C4)', () => {
  it('rejects a CSV record larger than max_record_size', () => {
    const bigField = 'x'.repeat(STATEMENT_MAX_RECORD_BYTES + 1);
    const csv = [
      'Date,Amount,Description',
      `2026-01-01,-1.00,${bigField}`,
    ].join('\n');
    expect(() =>
      parseStatementCsv(csv, {
        format: 'generic',
        amountColumn: 'Amount',
        payeeColumn: 'Description',
      }),
    ).toThrow(/Max Record Size/);
  });

  it('rejects a CSV with more than the maximum number of rows', () => {
    const csv = [
      'Date,Amount',
      ...Array.from({ length: STATEMENT_MAX_ROWS + 1 }, () =>
        '2026-01-01,-1.00',
      ),
    ].join('\n');
    expect(() =>
      parseStatementCsv(csv, { format: 'generic', amountColumn: 'Amount' }),
    ).toThrow(new RegExp(`maximum of ${STATEMENT_MAX_ROWS} rows`));
  });

  it('rejects a statement file larger than STATEMENT_MAX_BYTES', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-import-'));
    try {
      const file = path.join(root, 'big.csv');
      await fs.writeFile(file, Buffer.alloc(STATEMENT_MAX_BYTES + 1, 0x61));
      await expect(parseStatementFile(file)).rejects.toThrow(
        new RegExp(
          `maximum size of ${STATEMENT_MAX_BYTES} bytes`,
        ),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
