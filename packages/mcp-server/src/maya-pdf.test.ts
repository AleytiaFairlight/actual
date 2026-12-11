import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseMayaCreditCardPdf, parseMayaSavingsPdf } from './maya-pdf';
import {
  mayaCreditCardToTransactions,
  mayaSavingsToTransactions,
  parseStatementPdf,
} from './statement-import';

const savingsFixture = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures', 'maya-savings-fixture.pdf'),
);
const ccFixture = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures', 'maya-cc-fixture.pdf'),
);
const plainFixture = fs.readFileSync(
  path.join(import.meta.dirname, 'fixtures', 'plain.pdf'),
);

describe('parseMayaSavingsPdf', () => {
  it('extracts metadata and every row', async () => {
    const statement = await parseMayaSavingsPdf(new Uint8Array(savingsFixture));

    expect(statement.accountLast4).toBe('4561');
    expect(statement.statementDate).toBe('2026-12-01');
    expect(statement.period).toBe('1-30 Nov 2026');
    expect(statement.openingBalance).toBe(1000);
    expect(statement.closingBalance).toBe(1116.2);
    expect(statement.transactions).toEqual([
      {
        date: '2026-11-01',
        details: 'Interest Applied (at 3.0% p.a.)',
        amount: 0.1,
        referenceId: '1111111111',
        runningBalance: 1000.1,
      },
      {
        date: '2026-11-13',
        details: 'Wallet Transfer',
        amount: 166,
        referenceId: 'aaaa1111bbbb',
        runningBalance: 1166.1,
      },
      {
        date: '2026-11-13',
        details: 'Auto Cash-In',
        amount: -50,
        referenceId: 'cccc2222dddd',
        runningBalance: 1116.1,
      },
      {
        date: '2026-11-14',
        details: 'Boost Campaign Interest applied (at 4.00% p.a.)',
        amount: 0.13,
        referenceId: 'eeee3333ffff',
        runningBalance: 1116.23,
      },
      {
        date: '2026-11-14',
        details: 'Boost Campaign Interest Withholding Tax',
        amount: -0.03,
        referenceId: 'eeee3333ffff',
        runningBalance: 1116.2,
      },
    ]);
  });

  it('converts to import transactions and validates the balance chain', async () => {
    const statement = await parseMayaSavingsPdf(new Uint8Array(savingsFixture));
    const transactions = mayaSavingsToTransactions(statement);

    expect(transactions).toHaveLength(5);
    expect(transactions[1]).toEqual({
      date: '2026-11-13',
      amount: 16600,
      payee_name: 'Wallet Transfer',
      imported_payee: 'Wallet Transfer',
      notes: 'Ref: aaaa1111bbbb',
      imported_id:
        'maya-savings:4561:2026-12-01:aaaa1111bbbb:1',
    });
    // The tax row shares a reference id with its interest row; the index
    // keeps dedup ids distinct.
    expect(transactions[3].imported_id).toBe(
      'maya-savings:4561:2026-12-01:eeee3333ffff:3',
    );
    expect(transactions[4].imported_id).toBe(
      'maya-savings:4561:2026-12-01:eeee3333ffff:4',
    );
    expect(
      transactions.reduce((acc, t) => acc + t.amount, 0),
    ).toBe(111620 - 100000);
  });

  it('rejects non-Maya-Savings PDFs', async () => {
    await expect(
      parseMayaSavingsPdf(new Uint8Array(ccFixture)),
    ).rejects.toThrow(/Not a Maya Savings statement/);
    await expect(
      parseMayaSavingsPdf(new Uint8Array(plainFixture)),
    ).rejects.toThrow(/Not a Maya Savings statement/);
  });
});

describe('parseMayaCreditCardPdf', () => {
  it('extracts header figures and every row', async () => {
    const statement = await parseMayaCreditCardPdf(new Uint8Array(ccFixture));

    expect(statement.cardLast4).toBe('6204');
    expect(statement.billingDate).toBe('2026-11-01');
    expect(statement.previousBalance).toBe(4361.46);
    expect(statement.totalDue).toBe(2166.86);
    expect(statement.dueDate).toBe('2026-11-23');
    expect(statement.minimumDue).toBe(500);
    expect(statement.transactions).toEqual([
      {
        date: '2026-10-01',
        postDate: '2026-10-02',
        details: 'GADC URDANETABYPASS SOK URDANETA PH',
        amount: 433,
      },
      {
        date: '2026-09-30',
        postDate: '2026-10-02',
        details: 'LATE POSTED CAFE PH',
        amount: 100,
      },
      {
        date: '2026-10-03',
        postDate: '2026-10-03',
        details: 'BILL PAYMENT',
        amount: -4361.46,
      },
      {
        date: '2026-10-03',
        postDate: '2026-10-04',
        details: 'MCDO SAN CARLOS SAN CARLOS PH',
        amount: 193,
      },
      {
        date: '2026-10-19',
        postDate: '2026-10-19',
        details: 'ANTHROPIC* CLAUDE SUB ANTHROPIC.COM US 22.40 U.S.DOLLARS',
        amount: 1440.86,
      },
    ]);
  });

  it('flips statement signs for Actual and validates the total due', async () => {
    const statement = await parseMayaCreditCardPdf(new Uint8Array(ccFixture));
    const transactions = mayaCreditCardToTransactions(statement);

    expect(transactions.map(t => t.amount)).toEqual([
      -43300, -10000, 436146, -19300, -144086,
    ]);
    expect(transactions[0]).toEqual({
      date: '2026-10-01',
      amount: -43300,
      payee_name: 'GADC URDANETABYPASS SOK URDANETA PH',
      imported_payee: 'GADC URDANETABYPASS SOK URDANETA PH',
      notes: null,
      imported_id: 'maya-cc:6204:2026-11-01:0',
    });
  });

  it('accepts a credit-balance statement where total due is clamped to 0', () => {
    const transactions = mayaCreditCardToTransactions({
      cardLast4: '6204',
      billingDate: '2026-07-01',
      period: '02 Jun 2026 to 01 Jul 2026',
      previousBalance: 5653.81,
      totalDue: 0,
      dueDate: '2026-07-21',
      minimumDue: 0,
      transactions: [
        {
          date: '2026-06-04',
          postDate: '2026-06-04',
          details: 'BILL PAYMENT',
          amount: -38127.98,
        },
        {
          date: '2026-06-08',
          postDate: '2026-06-09',
          details: 'POARK PALACE PANGASINAN PH',
          amount: 32456.17,
        },
      ],
    });
    expect(transactions.map(t => t.amount)).toEqual([3812798, -3245617]);
  });

  it('rejects non-Maya-Credit-Card PDFs', async () => {
    await expect(
      parseMayaCreditCardPdf(new Uint8Array(savingsFixture)),
    ).rejects.toThrow(/Not a Maya Credit Card statement/);
  });
});

describe('parseStatementPdf auto-detection', () => {
  it('routes Maya Savings and Credit Card PDFs by content', async () => {
    const savings = await parseStatementPdf(new Uint8Array(savingsFixture));
    expect(savings.format).toBe('maya-savings-pdf');

    const cc = await parseStatementPdf(new Uint8Array(ccFixture));
    expect(cc.format).toBe('maya-creditcard-pdf');
  });
});
