import { extractPdfLines } from './pdf-lines';

/**
 * Maya Bank statement (PDF) parsers.
 *
 * Two statement types are produced by the Maya app:
 *
 *   - "Consumer Savings" statements (monthly PDFs): every row renders as
 *     `Description | Amount | Running Balance`, followed by a
 *     `Reference ID:` line and a time line like `8 Jan, 04:27 PM`
 *     (counterparty details for wallet transfers follow the time line).
 *     Amounts are signed (`- 186.92` is a debit).
 *
 *   - "Maya Black Credit Card" statements (monthly PDFs): every row renders
 *     as `TxnDate | PostDate | Description | Amount` (dates like `12 Apr`),
 *     with the description sometimes wrapping onto lines *above* the date
 *     line and foreign-currency charges carrying an extra
 *     `22.40 U.S.DOLLARS` line. Purchases are positive, bill payments
 *     negative. Header labels are not in the text layer; the previous
 *     balance is the first summary value and the total due sits on the
 *     `23 Nov 2026 | 6,910.34 PHP` due-date line.
 */

export type MayaSavingsTransaction = {
  /** Transaction date as YYYY-MM-DD (time of day dropped). */
  date: string;
  details: string;
  /** Signed amount in PHP (credits positive). */
  amount: number;
  /** Bank reference id, when present on the row. */
  referenceId: string | null;
  runningBalance: number;
};

export type MayaSavingsStatement = {
  accountLast4: string | null;
  accountNumber: string | null;
  /** Statement date as YYYY-MM-DD. */
  statementDate: string | null;
  /** Period label, e.g. `1-30 Nov 2026`. */
  period: string | null;
  openingBalance: number | null;
  closingBalance: number | null;
  transactions: MayaSavingsTransaction[];
};

export type MayaCreditCardTransaction = {
  /** Transaction date as YYYY-MM-DD. */
  date: string;
  /** Posting date as YYYY-MM-DD. */
  postDate: string;
  details: string;
  /** Statement-signed amount in PHP (purchases positive, payments negative). */
  amount: number;
};

export type MayaCreditCardStatement = {
  cardLast4: string | null;
  /** Billing date as YYYY-MM-DD. */
  billingDate: string | null;
  period: string | null;
  previousBalance: number | null;
  totalDue: number | null;
  dueDate: string | null;
  minimumDue: number | null;
  transactions: MayaCreditCardTransaction[];
};

const MONTHS: Record<string, number> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
  January: 1,
  February: 2,
  March: 3,
  April: 4,
  June: 6,
  July: 7,
  August: 8,
  September: 9,
  October: 10,
  November: 11,
  December: 12,
};

function monthNumber(name: string): number | null {
  return MONTHS[name] ?? MONTHS[name.slice(0, 3)] ?? null;
}

function pad2(value: string | number): string {
  return String(value).padStart(2, '0');
}

function formatDate(year: number, month: number, day: string | number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Parses `1 December 2026` / `23 Nov 2026` into YYYY-MM-DD. */
export function parseLongDate(value: string): string | null {
  const match = value.trim().match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (!match) {
    return null;
  }
  const month = monthNumber(match[2]);
  if (!month) {
    return null;
  }
  return formatDate(Number(match[3]), month, match[1]);
}

function parseAmount(value: string): number {
  const negative = value.trim().startsWith('-');
  const parsed = Number.parseFloat(value.replace(/[^\d.]/g, ''));
  return negative ? -parsed : parsed;
}

const SAVINGS_ROW_RE = /^(.+) \| (-? ?[\d,]+\.\d{2}) \| ([\d,]+\.\d{2})$/;
const SAVINGS_DATE_RE =
  /^(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec), (\d{2}:\d{2} [AP]M)$/;
const PHP_VALUE_RE = /^(-? ?[\d,]+\.\d{2}) PHP$/;

/**
 * Parses a Maya "Consumer Savings" statement PDF.
 */
export async function parseMayaSavingsPdf(
  buffer: Uint8Array,
): Promise<MayaSavingsStatement> {
  const lines = await extractPdfLines(buffer);

  if (!lines.some(line => line === 'Consumer Savings')) {
    throw new Error(
      'Not a Maya Savings statement: no "Consumer Savings" account type found in the PDF.',
    );
  }

  let accountNumber: string | null = null;
  let statementDate: string | null = null;
  let period: string | null = null;
  let periodYear: number | null = null;
  let periodMonth: number | null = null;
  const headerValues: number[] = [];
  let sawTransactionsHeading = false;

  const transactions: MayaSavingsTransaction[] = [];
  let pending: {
    date: string | null;
    details: string;
    amount: number;
    referenceId: string | null;
    runningBalance: number;
  } | null = null;

  const statementYearMonth = (): { year: number; month: number } | null => {
    if (statementDate) {
      const [y, m] = statementDate.split('-').map(Number);
      return { year: y, month: m };
    }
    if (periodYear !== null && periodMonth !== null) {
      return { year: periodYear, month: periodMonth };
    }
    return null;
  };

  for (const line of lines) {
    if (!sawTransactionsHeading) {
      const phpMatch = line.match(PHP_VALUE_RE);
      if (phpMatch) {
        headerValues.push(parseAmount(phpMatch[1]));
      }
    }

    if (line === 'Transactions' && !sawTransactionsHeading) {
      sawTransactionsHeading = true;
      continue;
    }

    const accountMatch = line.match(/^(\d{4} \d{4} \d{4})$/);
    if (accountMatch && !accountNumber) {
      accountNumber = accountMatch[1];
      continue;
    }

    const statementDateMatch = line.match(/^Statement date: (.+)$/);
    if (statementDateMatch && !statementDate) {
      statementDate = parseLongDate(statementDateMatch[1]);
      continue;
    }

    const periodMatch = line.match(
      /^(\d{1,2})-(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/,
    );
    if (periodMatch && !period) {
      period = line;
      periodMonth = monthNumber(periodMatch[3]);
      periodYear = Number(periodMatch[4]);
      continue;
    }

    const rowMatch = line.match(SAVINGS_ROW_RE);
    if (rowMatch) {
      // A new row while the previous one never got a date line: keep the
      // new row, the dated-less one is dropped (should not happen).
      pending = {
        date: null,
        details: rowMatch[1].trim(),
        amount: parseAmount(rowMatch[2]),
        referenceId: null,
        runningBalance: parseAmount(rowMatch[3]),
      };
      continue;
    }

    if (!pending) {
      continue;
    }

    const referenceMatch = line.match(/^Reference ID: (\S+)$/);
    if (referenceMatch) {
      pending.referenceId = referenceMatch[1];
      continue;
    }

    const dateMatch = line.match(SAVINGS_DATE_RE);
    if (dateMatch) {
      const base = statementYearMonth();
      // Rows belong to the statement month; a December row on a January
      // statement belongs to the previous year.
      let year = base?.year ?? periodYear ?? new Date().getFullYear();
      const month = monthNumber(dateMatch[2]) as number;
      if (base && month > base.month) {
        year -= 1;
      }
      pending.date = formatDate(year, month, dateMatch[1]);
      transactions.push(pending as MayaSavingsTransaction);
      pending = null;
      continue;
    }
    // Anything else between a row and its date line is ignored (there is
    // normally just the reference line).
  }

  if (transactions.length === 0) {
    throw new Error('Not a Maya Savings statement: no transactions found in the PDF.');
  }

  const openingBalance =
    headerValues.length > 0
      ? headerValues[0]
      : transactions[0].runningBalance - transactions[0].amount;

  return {
    accountLast4: accountNumber ? accountNumber.slice(-4) : null,
    accountNumber,
    statementDate,
    period,
    openingBalance,
    closingBalance: transactions[transactions.length - 1].runningBalance,
    transactions,
  };
}

const CC_DATE_PAIR_RE =
  /^(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \| (\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \| (.*)$/;
const CC_DUE_RE = /^(\d{1,2} [A-Za-z]+ \d{4}) \| ([\d,]+\.\d{2}) PHP$/;
const CC_PERIOD_RE =
  /^(\d{1,2}) ([A-Za-z]{3}) (\d{4}) to (\d{1,2}) ([A-Za-z]{3}) (\d{4})$/;

/**
 * Parses a Maya Black Credit Card statement PDF.
 */
export async function parseMayaCreditCardPdf(
  buffer: Uint8Array,
): Promise<MayaCreditCardStatement> {
  const lines = await extractPdfLines(buffer);

  const cardHeader = lines.find(line =>
    /^Maya Black Credit Card \(\d{4}\)/.test(line),
  );
  const shortHeader = lines.some(line => line === 'Maya Black CC');
  if (!cardHeader && !shortHeader) {
    throw new Error(
      'Not a Maya Credit Card statement: no "Maya Black Credit Card" header found in the PDF.',
    );
  }
  const cardLast4 =
    cardHeader?.match(/\((\d{4})\)/)?.[1] ??
    lines.find(line => /^\d{4}$/.test(line)) ??
    null;

  let billingDate: string | null = null;
  let period: string | null = null;
  let periodEndMonth: number | null = null;
  let periodEndYear: number | null = null;
  let previousBalance: number | null = null;
  let totalDue: number | null = null;
  let dueDate: string | null = null;
  let minimumDue: number | null = null;
  let sawTransactionsHeading = false;
  let dueLineIndex = -1;

  const transactions: MayaCreditCardTransaction[] = [];
  let pendingDescription: string[] = [];

  const yearForMonth = (month: number): number => {
    // Anchor on the period END: transaction dates can precede the period
    // start (late posting), and a December charge on a January statement
    // belongs to the previous year.
    const endYear = periodEndYear ?? new Date().getFullYear();
    const endMonth = periodEndMonth ?? 12;
    return month > endMonth ? endYear - 1 : endYear;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const billingMatch = line.match(/^Billing date: (.+)$/);
    if (billingMatch && !billingDate) {
      billingDate = parseLongDate(billingMatch[1]);
      continue;
    }

    const periodMatch = line.match(CC_PERIOD_RE);
    if (periodMatch && !period) {
      period = line;
      periodEndMonth = monthNumber(periodMatch[5]);
      periodEndYear = Number(periodMatch[6]);
      continue;
    }

    if (!sawTransactionsHeading) {
      const dueMatch = line.match(CC_DUE_RE);
      if (dueMatch && totalDue === null) {
        dueDate = parseLongDate(dueMatch[1]);
        totalDue = parseAmount(dueMatch[2]);
        dueLineIndex = i;
        continue;
      }
      const phpMatch = line.match(PHP_VALUE_RE);
      if (phpMatch && previousBalance === null && dueLineIndex === -1) {
        previousBalance = parseAmount(phpMatch[1]);
        continue;
      }
      if (previousBalance !== null && totalDue === null) {
        // Summary values between previous balance and the due line are
        // payments/charges breakdowns; the rows themselves carry the data.
        continue;
      }
    }

    if (
      totalDue !== null &&
      minimumDue === null &&
      dueLineIndex >= 0 &&
      i > dueLineIndex
    ) {
      const phpMatch = line.match(PHP_VALUE_RE);
      if (phpMatch) {
        minimumDue = parseAmount(phpMatch[1]);
        continue;
      }
    }

    if (line === 'Transactions') {
      sawTransactionsHeading = true;
      pendingDescription = [];
      continue;
    }

    // Page furniture: never part of a description.
    if (
      line === 'Statement of Account' ||
      /^Maya Black Credit Card \(\d{4}\) \|/.test(line) ||
      /^Transactions$/.test(line) ||
      CC_PERIOD_RE.test(line) ||
      /^Page \d+ of \d+$/.test(line)
    ) {
      continue;
    }

    const datePair = line.match(CC_DATE_PAIR_RE);
    if (datePair) {
      const rest = datePair[5].trim();
      const amountOnly = rest.match(/^(-? ?[\d,]+\.\d{2})$/);
      const descAndAmount = rest.match(/^(.+) \| (-? ?[\d,]+\.\d{2})$/);
      let details = '';
      let amountText: string;

      if (amountOnly) {
        amountText = amountOnly[1];
        details = pendingDescription.join(' ').trim();
      } else if (descAndAmount) {
        amountText = descAndAmount[2];
        details = [...pendingDescription, descAndAmount[1].trim()]
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
      } else {
        // Unrecognized tail: keep the lines for the next row.
        pendingDescription.push(line);
        continue;
      }

      const txnMonth = monthNumber(datePair[2]) as number;
      const postMonth = monthNumber(datePair[4]) as number;
      transactions.push({
        date: formatDate(yearForMonth(txnMonth), txnMonth, datePair[1]),
        postDate: formatDate(yearForMonth(postMonth), postMonth, datePair[3]),
        details,
        amount: parseAmount(amountText),
      });
      pendingDescription = [];
      continue;
    }

    // Anything else before a date line is a wrapped description line
    // (including foreign-currency lines like `22.40 U.S.DOLLARS`). Lines
    // before the Transactions heading are header matter, not descriptions.
    if (!sawTransactionsHeading) {
      continue;
    }
    pendingDescription.push(line);
  }

  if (transactions.length === 0) {
    throw new Error(
      'Not a Maya Credit Card statement: no transactions found in the PDF.',
    );
  }

  return {
    cardLast4,
    billingDate,
    period,
    previousBalance,
    totalDue,
    dueDate,
    minimumDue,
    transactions,
  };
}
