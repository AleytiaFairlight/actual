import { describe, expect, it } from 'vitest';

import {
  parseStatementCsv,
  resolveMapping,
} from './statement-import';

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
