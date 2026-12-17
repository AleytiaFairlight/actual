import fs from 'node:fs/promises';
import path from 'node:path';

import { parse as csvParse } from 'csv-parse/sync';

import {
  parseGotymePdf,
  type GotymeStatementPdf,
} from './gotyme-pdf';
import {
  parseMayaCreditCardPdf,
  parseMayaSavingsPdf,
  type MayaCreditCardStatement,
  type MayaSavingsStatement,
} from './maya-pdf';

/**
 * Statement import for Philippine wallets and banks.
 *
 * GoTyme, GCash and Maya do not expose personal open-banking APIs, but all
 * three can export transaction history as CSV (GCash via the emailed
 * "Request Transaction History" file, GoTyme and Maya via in-app exports).
 * This module parses those files into transactions that can be imported
 * straight into an Actual account, and is the backbone of the
 * `import_statement` MCP tool.
 *
 * Column layouts drift between app versions, so every preset is a
 * documented best-effort default that callers can override field by field.
 */

/**
 * Size caps for statement inputs (C4): caller-supplied statements are
 * untrusted input, so every entry point is bounded before/during parsing —
 * base64 payloads in tools.ts, statement files here, CSV records/rows
 * below, and PDF pages in pdf-lines.ts. 25 MiB is far above a year of
 * wallet transactions while keeping a hostile payload from exhausting
 * memory. `STATEMENT_MAX_BYTES` is also re-exported from tools.ts.
 */
export const STATEMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Per-record CSV size cap passed to csv-parse as `max_record_size`. */
export const STATEMENT_MAX_RECORD_BYTES = 1_000_000;
/** Maximum number of CSV data rows accepted from one statement. */
export const STATEMENT_MAX_ROWS = 100_000;

export type StatementFormat =
  | 'auto'
  | 'gcash'
  | 'gotyme'
  | 'maya'
  | 'generic'
  | 'gotyme-pdf'
  | 'maya-savings-pdf'
  | 'maya-creditcard-pdf';

export type StatementMapping = {
  /** CSV delimiter. */
  delimiter?: string;
  /** Lines to skip at the start of the file (titles, balances...). */
  skipStartLines?: number;
  /** Lines to skip at the end of the file (footers, totals...). */
  skipEndLines?: number;
  /** Column name holding the transaction date. */
  dateColumn?: string;
  /** Date format, e.g. `yyyy-MM-dd`, `MM/dd/yyyy`, `dd/MM/yyyy`, `yyyy-MM-dd HH:mm:ss`. */
  dateFormat?: string;
  /** Column name holding the payee / description. */
  payeeColumn?: string;
  /** Column name holding extra notes / reference number. */
  notesColumn?: string;
  /** Column name holding the debit (money out) amount. */
  debitColumn?: string;
  /** Column name holding the credit (money in) amount. */
  creditColumn?: string;
  /**
   * Column name holding a signed amount. When both a signed amount and
   * debit/credit columns exist, the signed amount wins.
   */
  amountColumn?: string;
  /** A unique bank reference column, used as `imported_id`. */
  referenceColumn?: string;
};

export type ParsedStatementTransaction = {
  date: string;
  amount: number;
  payee_name: string | null;
  imported_payee: string | null;
  notes: string | null;
  imported_id: string | null;
};

type CsvRecord = Record<string, string>;

const PRESETS: Record<
  Exclude<
    StatementFormat,
    'auto' | 'generic' | 'gotyme-pdf' | 'maya-savings-pdf' | 'maya-creditcard-pdf'
  >,
  StatementMapping
> = {
  // GCash "Transaction History" CSV, e.g. as emailed by the app:
  // Date,Reference ID,Transaction Type,Description,Debit,Credit
  gcash: {
    skipStartLines: 0,
    dateColumn: 'Date',
    referenceColumn: 'Reference ID',
    payeeColumn: 'Description',
    notesColumn: 'Transaction Type',
    debitColumn: 'Debit',
    creditColumn: 'Credit',
  },
  // GoTyme app transaction export:
  // Date,Description,Reference,Debit,Credit
  gotyme: {
    dateColumn: 'Date',
    payeeColumn: 'Description',
    notesColumn: 'Reference',
    debitColumn: 'Debit',
    creditColumn: 'Credit',
  },
  // Maya transaction history export:
  // Date,Description,Reference,Debit,Credit
  maya: {
    dateColumn: 'Date',
    payeeColumn: 'Description',
    notesColumn: 'Reference',
    debitColumn: 'Debit',
    creditColumn: 'Credit',
  },
};

const AUTO_FORMAT_GUESSES: Array<
  [Exclude<StatementFormat, 'auto'>, string[]]
> = [
  ['gcash', ['reference id', 'transaction type']],
  ['gotyme', ['gotyme', 'go save']],
  ['maya', ['maya']],
];

function guessFormat(header: string[]): Exclude<StatementFormat, 'auto'> {
  const lower = header.map(name => name.trim().toLowerCase());
  for (const [format, markers] of AUTO_FORMAT_GUESSES) {
    if (markers.some(marker => lower.some(name => name.includes(marker)))) {
      return format;
    }
  }
  return 'generic';
}

export function resolveMapping(
  format: StatementFormat,
  header: string[],
  overrides: StatementMapping = {},
): { mapping: StatementMapping; format: Exclude<StatementFormat, 'auto'> } {
  const resolvedFormat = format === 'auto' ? guessFormat(header) : format;
  const preset =
    resolvedFormat === 'generic' ||
    resolvedFormat === 'gotyme-pdf' ||
    resolvedFormat === 'maya-savings-pdf' ||
    resolvedFormat === 'maya-creditcard-pdf'
      ? {}
      : PRESETS[resolvedFormat];
  return { mapping: { ...preset, ...overrides }, format: resolvedFormat };
}

const DATE_FORMATS = new Map<string, (value: string) => string>([
  ['yyyy-MM-dd', parseYearFirstDate],
  ['yyyy/MM/dd', parseYearFirstDate],
  ['dd/MM/yyyy', parseDayFirstDate],
  ['dd-MM-yyyy', parseDayFirstDate],
  ['MM/dd/yyyy', parseMonthFirstDate],
  ['MM-dd-yyyy', parseMonthFirstDate],
]);

function parseYearFirstDate(value: string): string {
  const match = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (!match) {
    throw new Error('Could not parse date value in the statement file.');
  }
  return formatDate(match[1], match[2], match[3]);
}

function parseDayFirstDate(value: string): string {
  const match = value.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (!match) {
    throw new Error('Could not parse date value in the statement file.');
  }
  return formatDate(match[3], match[2], match[1]);
}

function parseMonthFirstDate(value: string): string {
  const match = value.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (!match) {
    throw new Error('Could not parse date value in the statement file.');
  }
  return formatDate(match[3], match[1], match[2]);
}

function formatDate(year: string, month: string, day: string): string {
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function parseDate(value: string, format?: string): string {
  const trimmed = value.trim();
  const iso = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) {
    return iso[1];
  }
  const parser = format ? DATE_FORMATS.get(format) : undefined;
  if (parser) {
    return parser(trimmed);
  }
  // Last resort: try every known format.
  for (const fallback of DATE_FORMATS.values()) {
    try {
      return fallback(trimmed);
    } catch {
      // try the next one
    }
  }
  throw new Error('Could not parse date value in the statement file.');
}

function parseMoney(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '-') {
    return null;
  }
  const negative = trimmed.startsWith('(') || trimmed.includes('−') || trimmed.startsWith('-');
  const cleaned = trimmed
    .replace(/[^\d.,]/g, '')
    .replace(/,/g, '');
  const parsed = Number.parseFloat(cleaned);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return negative ? -parsed : parsed;
}

/**
 * Actual stores amounts as integers in minor units (₱125.50 → 12550),
 * same convention as `amountToInteger` in the core library.
 */
function amountToInteger(amount: number): number {
  return Math.round(amount * 100);
}

function cell(record: CsvRecord, column: string | undefined): string {
  if (!column) {
    return '';
  }
  return (record[column] ?? '').trim();
}

/**
 * Parses CSV contents into import-ready transactions.
 */
export function parseStatementCsv(
  contents: string,
  options: StatementMapping & { format?: StatementFormat } = {},
): { transactions: ParsedStatementTransaction[]; format: string } {
  const delimiter = options.delimiter ?? ',';
  const skipStart = Math.max(0, options.skipStartLines ?? 0);
  const skipEnd = Math.max(0, options.skipEndLines ?? 0);

  let body = contents;
  if (skipStart > 0 || skipEnd > 0) {
    const lines = contents.split(/\r?\n/);
    const end = skipEnd > 0 ? lines.length - skipEnd : lines.length;
    if (skipStart >= end) {
      throw new Error('Cannot skip more lines than exist in the file');
    }
    body = lines.slice(skipStart, end).join('\n');
  }

  const rows: CsvRecord[] = csvParse(body, {
    delimiter,
    bom: true,
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    // Bound a single record so one giant field cannot exhaust memory
    // during the synchronous parse. csv-parse 7 has no row-count option,
    // so the row cap is enforced right after parsing below.
    max_record_size: STATEMENT_MAX_RECORD_BYTES,
  });

  if (rows.length > STATEMENT_MAX_ROWS) {
    throw new Error(
      `Statement exceeds the maximum of ${STATEMENT_MAX_ROWS} rows.`,
    );
  }

  if (rows.length === 0) {
    return { transactions: [], format: options.format ?? 'generic' };
  }

  const header = Object.keys(rows[0]);
  const { mapping, format } = resolveMapping(
    options.format ?? 'auto',
    header,
    options,
  );

  // Auto-detect common column names so the generic preset works without
  // an explicit mapping for every file.
  const autoDetect = (name: string | undefined, candidates: string[]) => {
    const target = name?.trim().toLowerCase();
    if (target) {
      return header.find(column => column.trim().toLowerCase() === target);
    }
    return header.find(column =>
      candidates.includes(column.trim().toLowerCase()),
    );
  };

  const dateColumn = autoDetect(mapping.dateColumn, ['date', 'transaction date', 'posted date']);
  const payeeColumn = autoDetect(mapping.payeeColumn, ['description', 'payee', 'merchant', 'details']);
  const notesColumn = autoDetect(mapping.notesColumn, ['notes', 'reference', 'reference id', 'transaction type']);
  const debitColumn = autoDetect(mapping.debitColumn, ['debit', 'withdrawal', 'money out']);
  const creditColumn = autoDetect(mapping.creditColumn, ['credit', 'deposit', 'money in']);
  const amountColumn = autoDetect(mapping.amountColumn, ['amount']);
  const referenceColumn = autoDetect(mapping.referenceColumn, ['reference id', 'reference', 'transaction id']);

  // Errors deliberately do not echo the header row (or any other file
  // contents): the caller may be a remote MCP client, and parse errors
  // must not become a way to read back arbitrary file contents.
  if (!dateColumn) {
    throw new Error(
      'Could not find a date column in the CSV statement. Pass dateColumn to point at the right column.',
    );
  }

  const hasAmount = Boolean(amountColumn || (debitColumn && creditColumn));
  if (!hasAmount) {
    throw new Error(
      'Could not find amount columns in the CSV statement. Pass amountColumn, or debitColumn and creditColumn.',
    );
  }

  const transactions: ParsedStatementTransaction[] = [];

  for (const record of rows) {
    const debit = amountColumn
      ? null
      : parseMoney(cell(record, debitColumn));
    const credit = amountColumn
      ? null
      : parseMoney(cell(record, creditColumn));
    const signed = amountColumn
      ? parseMoney(cell(record, amountColumn))
      : null;

    const amount = signed ?? (debit !== null ? -debit : (credit ?? 0));

    const date = parseDate(cell(record, dateColumn), mapping.dateFormat);

    const payee = cell(record, payeeColumn);
    const notes = cell(record, notesColumn);
    const reference = cell(record, referenceColumn);

    transactions.push({
      date,
      amount: amountToInteger(amount),
      payee_name: payee || 'Unknown payee',
      imported_payee: payee || notes || 'Unknown payee',
      notes: notes || null,
      imported_id: reference || null,
    });
  }

  return { transactions, format };
}

/**
 * Converts parsed GoTyme e-statement sections into import-ready
 * transactions. Zero-amount rows are dropped; the section document id +
 * row index form the `imported_id`, so re-importing the same PDF is a
 * no-op.
 */
export function gotymeStatementToTransactions(
  pdf: GotymeStatementPdf,
): ParsedStatementTransaction[] {
  const transactions: ParsedStatementTransaction[] = [];
  for (const statement of pdf.sections) {
    let rowIndex = 0;
    for (const row of statement.transactions) {
      if (row.credit === 0 && row.debit === 0) {
        continue;
      }
      const details = row.details || null;
      const amount =
        row.credit !== 0
          ? amountToInteger(row.credit)
          : -amountToInteger(row.debit);
      transactions.push({
        date: row.date,
        amount,
        payee_name: details,
        imported_payee: details,
        notes: null,
        imported_id: statement.docId
          ? `gotyme:${statement.docId}:${rowIndex}`
          : null,
      });
      rowIndex++;
    }
  }
  return transactions;
}

/**
 * Converts a parsed Maya Savings statement into import-ready transactions.
 * Amounts keep their statement sign. The running-balance chain is
 * validated first: a parse that drifts from the statement's own balances
 * throws instead of importing garbage. Zero-amount rows are dropped; the
 * statement date + bank reference + row index form the dedup id (the same
 * reference legitimately repeats for an interest credit and its tax).
 */
export function mayaSavingsToTransactions(
  statement: MayaSavingsStatement,
): ParsedStatementTransaction[] {
  const opening =
    statement.openingBalance ??
    (statement.transactions[0]
      ? statement.transactions[0].runningBalance -
        statement.transactions[0].amount
      : 0);

  let expected = opening;
  for (const row of statement.transactions) {
    expected += row.amount;
    if (Math.abs(expected - row.runningBalance) > 0.02) {
      // No row values (date, details, balances) in the message: parse
      // errors must not echo statement contents back to the caller.
      throw new Error(
        'Maya Savings running-balance mismatch: statement rows do not reconcile to the running balances.',
      );
    }
  }

  const transactions: ParsedStatementTransaction[] = [];
  for (const row of statement.transactions) {
    if (row.amount === 0) {
      continue;
    }
    const index = transactions.length;
    transactions.push({
      date: row.date,
      amount: amountToInteger(row.amount),
      payee_name: row.details || null,
      imported_payee: row.details || null,
      notes: row.referenceId ? `Ref: ${row.referenceId}` : null,
      imported_id: `maya-savings:${statement.accountLast4 ?? 'unknown'}:${
        statement.statementDate ?? 'unknown'
      }:${row.referenceId ?? 'noref'}:${index}`,
    });
  }
  return transactions;
}

/**
 * Converts a parsed Maya Credit Card statement into import-ready
 * transactions. Statement signs are flipped into Actual credit-card
 * convention: purchases (positive on the statement) become outflows and
 * bill payments become inflows. The statement is validated first:
 * previous balance + every row must land on the total due.
 */
export function mayaCreditCardToTransactions(
  statement: MayaCreditCardStatement,
): ParsedStatementTransaction[] {
  if (statement.previousBalance !== null && statement.totalDue !== null) {
    const sum = statement.transactions.reduce(
      (acc, row) => acc + row.amount,
      statement.previousBalance,
    );
    // A negative ending balance (overpayment) is shown as 0.00 due.
    const expectedDue = Math.max(0, sum);
    if (Math.abs(expectedDue - statement.totalDue) > 0.05) {
      // No balance values in the message: parse errors must not echo
      // statement contents back to the caller.
      throw new Error(
        'Maya Credit Card balance mismatch: previous balance plus rows does not reconcile to the total due.',
      );
    }
  }

  return statement.transactions
    .filter(row => row.amount !== 0)
    .map((row, index) => ({
      date: row.date,
      amount: amountToInteger(-row.amount),
      payee_name: row.details || null,
      imported_payee: row.details || null,
      notes: null,
      imported_id: `maya-cc:${statement.cardLast4 ?? 'unknown'}:${
        statement.billingDate ?? 'unknown'
      }:${index}`,
    }));
}

export type ParsedPdfStatement =
  | GotymeStatementPdf
  | MayaSavingsStatement
  | MayaCreditCardStatement;

/**
 * Parses a PDF e-statement (GoTyme, Maya Savings or Maya Credit Card,
 * auto-detected by content) into import-ready transactions.
 */
export async function parseStatementPdf(
  buffer: Uint8Array,
): Promise<{
  transactions: ParsedStatementTransaction[];
  format: string;
  statement: ParsedPdfStatement;
}> {
  // pdf.js transfers the buffer to its worker (detaching it), so every
  // attempt needs a fresh copy.
  const fresh = () => new Uint8Array(buffer);

  try {
    const statement = await parseGotymePdf(fresh());
    return {
      transactions: gotymeStatementToTransactions(statement),
      format: 'gotyme-pdf',
      statement,
    };
  } catch {
    // Not a GoTyme statement: fall through to the Maya parsers.
  }

  try {
    const statement = await parseMayaSavingsPdf(fresh());
    return {
      transactions: mayaSavingsToTransactions(statement),
      format: 'maya-savings-pdf',
      statement,
    };
  } catch {
    // Not a Maya Savings statement: try the credit card parser.
  }

  const statement = await parseMayaCreditCardPdf(fresh());
  return {
    transactions: mayaCreditCardToTransactions(statement),
    format: 'maya-creditcard-pdf',
    statement,
  };
}

export function isPdfBytes(buffer: Uint8Array): boolean {
  return (
    buffer.length > 4 &&
    buffer[0] === 0x25 && // %
    buffer[1] === 0x50 && // P
    buffer[2] === 0x44 && // D
    buffer[3] === 0x46 // F
  );
}

/**
 * Confines a caller-supplied `filepath` import argument to the directory
 * the operator configured in `ACTUAL_MCP_IMPORT_DIR`.
 *
 * When the env var is set, both the import directory and the file are
 * realpath-resolved (so symlinks escaping the directory are caught) and
 * the file must live under the import directory; the resolved path is
 * returned for the caller to read. When the env var is unset the path is
 * returned unchanged: a stdio server is an operator-trusted local process
 * and its operator already controls the machine, but operators exposing
 * the server remotely (e.g. HTTP transport) should set
 * `ACTUAL_MCP_IMPORT_DIR` so MCP callers can only import files from that
 * directory. Parse errors never echo file contents either way.
 */
export async function resolveConfinedImportPath(
  filepath: string,
  importDir: string | undefined = process.env.ACTUAL_MCP_IMPORT_DIR,
): Promise<string> {
  if (!importDir) {
    return filepath;
  }
  const [realImportDir, realFilepath] = await Promise.all([
    fs.realpath(importDir),
    fs.realpath(filepath),
  ]);
  const prefix = realImportDir.endsWith(path.sep)
    ? realImportDir
    : `${realImportDir}${path.sep}`;
  if (realFilepath !== realImportDir && !realFilepath.startsWith(prefix)) {
    throw new Error(
      'Import filepath is outside ACTUAL_MCP_IMPORT_DIR; refusing to read it.',
    );
  }
  return realFilepath;
}

/**
 * Reads a statement file from disk and parses it. Supported formats:
 * e-statement PDFs (GoTyme, Maya Savings, Maya Credit Card; `.pdf`,
 * auto-detected by content), plus `.csv`/`.tsv` transaction exports.
 * The file is confined to `ACTUAL_MCP_IMPORT_DIR` when that env var is
 * set (see `resolveConfinedImportPath`).
 */
export async function parseStatementFile(
  filepath: string,
  options: StatementMapping & { format?: StatementFormat } = {},
): Promise<{
  transactions: ParsedStatementTransaction[];
  format: string;
  statement?: ParsedPdfStatement;
}> {
  const confinedPath = await resolveConfinedImportPath(filepath);
  const stat = await fs.stat(confinedPath);
  if (stat.size > STATEMENT_MAX_BYTES) {
    throw new Error(
      `Statement file exceeds the maximum size of ${STATEMENT_MAX_BYTES} bytes.`,
    );
  }
  const bytes = await fs.readFile(confinedPath);
  if (confinedPath.toLowerCase().endsWith('.pdf') || isPdfBytes(bytes)) {
    return parseStatementPdf(bytes);
  }
  return parseStatementCsv(bytes.toString('utf-8'), options);
}
