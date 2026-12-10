import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseGotymePdf } from './gotyme-pdf';
import { gotymeStatementToTransactions } from './statement-import';

const fixture = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures', 'gotyme-statement.pdf'),
);
const twoSectionFixture = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures', 'gotyme-two-sections.pdf'),
);

describe('parseGotymePdf', () => {
  it('extracts account metadata and summary figures', async () => {
    const pdf = await parseGotymePdf(new Uint8Array(fixture));
    expect(pdf.sections).toHaveLength(1);
    const statement = pdf.sections[0];

    expect(statement.accountType).toBe('deposit');
    expect(statement.accountNumber).toBe('015699999999');
    expect(statement.period).toBe('01 Aug 2026 - 09 Dec 2026');
    expect(statement.docId).toBe('GSAFAKE0001');
    expect(statement.openingBalance).toBe(1000);
    expect(statement.totalCredit).toBe(1250.5);
    expect(statement.totalDebit).toBe(1080.25);
    expect(statement.closingBalance).toBe(1170.25);
  });

  it('parses every transaction row', async () => {
    const pdf = await parseGotymePdf(new Uint8Array(fixture));
    const { transactions } = pdf.sections[0];

    expect(transactions).toEqual([
      {
        date: '2026-08-01',
        details: 'Card payment at FAKE*MERCHANT, Card •••• 9999',
        credit: 0,
        debit: 1300,
        runningBalance: 1000,
      },
      {
        date: '2026-08-05',
        details:
          'Transfer to Juan Dela Cruz Maya Philippines, Inc (PayMaya Wallet), Account No. •••••••9999',
        credit: 0,
        debit: 10000,
        runningBalance: 6871.7,
      },
      {
        date: '2026-08-09',
        details: 'Earned interest',
        credit: 0.74,
        debit: 0,
        runningBalance: 6872.44,
      },
      {
        date: '2026-08-09',
        details: '',
        credit: 869.74,
        debit: 0,
        runningBalance: 7742.18,
      },
    ]);
  });

  it('splits a PDF holding multiple statements into sections', async () => {
    const pdf = await parseGotymePdf(new Uint8Array(twoSectionFixture));

    expect(pdf.sections).toHaveLength(2);
    expect(pdf.sections[0].goalSaveNo).toBe('*******11111');
    expect(pdf.sections[0].docId).toBe('GSAFAKE0002');
    expect(pdf.sections[1].goalSaveNo).toBe('*******22222');
    expect(pdf.sections[1].docId).toBe('GSAFAKE0003');
    expect(pdf.sections[0].transactions).toHaveLength(1);
    expect(pdf.sections[1].transactions).toHaveLength(1);
  });

  it('rejects PDFs that are not GoTyme statements', async () => {
    const bogus = fs.readFileSync(
      path.join(import.meta.dirname, 'fixtures', 'plain.pdf'),
    );
    await expect(parseGotymePdf(new Uint8Array(bogus))).rejects.toThrow(
      /[Nn]ot a GoTyme e-statement/,
    );
  });

  it('converts rows to import transactions with per-section dedup ids', async () => {
    const pdf = await parseGotymePdf(new Uint8Array(twoSectionFixture));
    const transactions = gotymeStatementToTransactions(pdf);

    expect(transactions).toHaveLength(2);
    expect(transactions[0].imported_id).toBe('gotyme:GSAFAKE0002:0');
    expect(transactions[1].imported_id).toBe('gotyme:GSAFAKE0003:0');
    expect(transactions[0].amount).toBe(-50000);
    expect(transactions[1].amount).toBe(25000);
  });
});
