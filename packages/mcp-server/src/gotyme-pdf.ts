import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * GoTyme Bank e-statement (PDF) parser.
 *
 * GoTyme's Philippine statements are text-based PDFs with one table per
 * account type. Two layouts exist and share the same row format:
 *
 *   - "Deposit account" (the everyday deposit account, with an
 *     `Account Number: 0156...` in the header)
 *   - "GoalSave" savings goals (with a `GoalSave No.: *******NNNNN` header)
 *
 * A single PDF can contain several statements back to back (e.g. two
 * GoalSave goals exported together), so the parser returns one section per
 * statement found.
 *
 * Rows look like:
 *
 *   Date | Details | Credits | Debits | Running Balance
 *   01 Aug 2026 | Card payment at SOME*MERCHANT, Card •••• 3630 | 0.00 | 1,300.00 | 16,871.70
 *
 * Details cells wrap over several lines (e.g. transfer descriptions with
 * masked account numbers), so rows are reconstructed from text lines: a new
 * row starts with a date, continuation lines append to the details until the
 * credits/debits/running-balance trio ends the row.
 */

export type GotymeStatementTransaction = {
  /** Transaction date as YYYY-MM-DD. */
  date: string;
  /** Raw description cell, whitespace-normalized. */
  details: string;
  /** Credit amount in PHP (decimal, 0 when none). */
  credit: number;
  /** Debit amount in PHP (decimal, 0 when none). */
  debit: number;
  /** Balance after the transaction, in PHP. */
  runningBalance: number;
};

export type GotymeStatement = {
  accountType: 'goal-save' | 'deposit';
  /** Deposit account number (masked or full), null for goal-save. */
  accountNumber: string | null;
  /** Masked GoalSave number (e.g. `*******45758`), null for deposit. */
  goalSaveNo: string | null;
  /** Statement period, e.g. `01 Aug 2026 - 09 Dec 2026`. */
  period: string | null;
  /** Statement document id; used to build import dedup ids. */
  docId: string | null;
  openingBalance: number | null;
  totalCredit: number | null;
  totalDebit: number | null;
  closingBalance: number | null;
  transactions: GotymeStatementTransaction[];
};

export type GotymeStatementPdf = {
  sections: GotymeStatement[];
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
};

const DATE_RE = /^(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})\b/;

/** `credits | debits | runningBalance`, always at the end of a line. */
const TRIO_RE = /([\d,]+\.\d{2})\s*\|\s*([\d,]+\.\d{2})\s*\|\s*([\d,]+\.\d{2})\s*$/;

function parseAmount(value: string): number {
  return Number.parseFloat(value.replace(/,/g, ''));
}

function parseMoneyValue(value: string): number | null {
  const match = value.match(/PHP\s*([\d,]+\.\d{2})/);
  return match ? parseAmount(match[1]) : null;
}

/**
 * Extracts per-line text from the PDF. Lines are grouped by their y
 * position so cells stay together, mirroring the visual table layout.
 */
async function extractLines(buffer: Uint8Array): Promise<string[]> {
  const doc = await getDocument({
    data: buffer,
    disableFontFace: true,
    isEvalSupported: false,
  }).promise;

  const lines: string[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();

      const items = (content.items as Array<{ str: string; transform: number[] }>)
        .filter(item => item.str.trim().length > 0);

      const pageLines: Array<Array<typeof items[number]>> = [];
      let current: Array<typeof items[number]> = [];
      let lastY: number | null = null;
      for (const item of items) {
        const y = item.transform[5];
        if (lastY === null || Math.abs(y - lastY) < 2.5) {
          current.push(item);
        } else {
          pageLines.push(current);
          current = [item];
        }
        lastY = y;
      }
      if (current.length > 0) {
        pageLines.push(current);
      }

      for (const line of pageLines) {
        line.sort((a, b) => a.transform[4] - b.transform[4]);
        lines.push(
          line
            .map(item => item.str)
            .join(' | ')
            .replace(/\s+/g, ' ')
            .trim(),
        );
      }
    }
  } finally {
    await doc.destroy();
  }

  return lines;
}

function formatDate(day: string, month: string, year: string): string {
  return `${year}-${String(MONTHS[month]).padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function newSection(): GotymeStatement {
  return {
    accountType: 'goal-save',
    accountNumber: null,
    goalSaveNo: null,
    period: null,
    docId: null,
    openingBalance: null,
    totalCredit: null,
    totalDebit: null,
    closingBalance: null,
    transactions: [],
  };
}

/**
 * Parses GoTyme e-statement PDF bytes. Returns one section per statement
 * found in the file (a PDF can contain several, e.g. multiple savings
 * goals), each with its metadata, summary figures and table rows.
 */
export async function parseGotymePdf(
  buffer: Uint8Array,
): Promise<GotymeStatementPdf> {
  const lines = await extractLines(buffer);

  const sections: GotymeStatement[] = [];
  let section = newSection();
  let sawAccountHeader = false;

  let pending: {
    date: string;
    details: string;
  } | null = null;

  const finalize = (details: string, credits: string, debits: string, running: string) => {
    if (!pending) {
      return;
    }
    const credit = parseAmount(credits);
    const debit = parseAmount(debits);
    section.transactions.push({
      date: pending.date,
      details,
      credit,
      debit,
      runningBalance: parseAmount(running),
    });
    pending = null;
  };

  // A new statement section starts at its account header.
  const startSection = () => {
    if (section.transactions.length > 0) {
      sections.push(section);
      section = newSection();
    }
  };

  for (const line of lines) {
    // Header metadata.
    if (line.startsWith('GoalSave No.')) {
      startSection();
      sawAccountHeader = true;
      section.accountType = 'goal-save';
      section.goalSaveNo = (line.split('|').at(-1) ?? '').trim() || null;
      continue;
    }
    if (line.startsWith('Account Number:')) {
      startSection();
      sawAccountHeader = true;
      section.accountType = 'deposit';
      section.accountNumber = (line.split('|').at(-1) ?? '').trim() || null;
      continue;
    }
    if (line.startsWith('Period:')) {
      section.period = (line.split('|').at(-1) ?? '').trim() || null;
      continue;
    }
    if (line.startsWith('Document ID:')) {
      section.docId = (line.split('|').at(-1) ?? '').trim() || null;
      continue;
    }
    if (line.startsWith('Opening balance')) {
      section.openingBalance = parseMoneyValue(line);
      continue;
    }
    if (line.startsWith('Total Credit')) {
      section.totalCredit = parseMoneyValue(line);
      continue;
    }
    if (line.startsWith('Total Debit')) {
      section.totalDebit = parseMoneyValue(line);
      continue;
    }
    if (line.startsWith('Closing balance')) {
      section.closingBalance = parseMoneyValue(line);
      continue;
    }

    const dateMatch = line.match(DATE_RE);
    if (dateMatch) {
      // A date-prefixed line starts a new row. Rows that never reached a
      // balance trio (e.g. the "Interest rate" range line) are discarded.
      pending = {
        date: formatDate(dateMatch[1], dateMatch[2], dateMatch[3]),
        details: line.slice(dateMatch[0].length).replace(/^\s*\|\s*/, '').trim(),
      };

      const trio = pending.details.match(TRIO_RE);
      if (trio) {
        const detailPart = pending.details
          .slice(0, trio.index)
          .replace(/\s*\|\s*$/, '')
          .trim();
        finalize(detailPart, trio[1], trio[2], trio[3]);
      }
      continue;
    }

    // Continuation: either the tail of a wrapped details cell or page
    // furniture. Only append while a row is still open.
    if (pending) {
      const rest = line.trim();
      const trio = rest.match(TRIO_RE);
      if (trio) {
        const detailTail = rest.slice(0, trio.index).replace(/\s*\|\s*$/, '').trim();
        finalize(
          [pending.details, detailTail].filter(Boolean).join(' '),
          trio[1],
          trio[2],
          trio[3],
        );
      } else {
        pending.details = [pending.details, rest].filter(Boolean).join(' ');
      }
    }
  }

  if (section.transactions.length > 0) {
    sections.push(section);
  }

  if (!sawAccountHeader) {
    throw new Error(
      'Not a GoTyme e-statement: no "Account Number" or "GoalSave No." found in the PDF.',
    );
  }

  return { sections };
}
