import { describe, expect, it, vi } from 'vitest';

const mockDoc = vi.hoisted(() => ({
  numPages: 0,
  getPage: vi.fn(async () => ({
    getTextContent: async () => ({ items: [] }),
  })),
  destroy: vi.fn(async () => undefined),
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: () => ({ promise: Promise.resolve(mockDoc) }),
}));

import { extractPdfLines, PDF_MAX_PAGES } from './pdf-lines';

describe('extractPdfLines page cap (C4)', () => {
  it('rejects PDFs over the page cap before parsing', async () => {
    mockDoc.numPages = PDF_MAX_PAGES + 1;
    mockDoc.getPage.mockClear();
    await expect(
      extractPdfLines(new Uint8Array([0x25, 0x50, 0x44, 0x46])),
    ).rejects.toThrow(
      new RegExp(`maximum of ${PDF_MAX_PAGES} pages`),
    );
    expect(mockDoc.getPage).not.toHaveBeenCalled();
  });

  it('accepts PDFs at or under the page cap', async () => {
    mockDoc.numPages = 2;
    mockDoc.getPage.mockClear();
    await expect(
      extractPdfLines(new Uint8Array([0x25, 0x50, 0x44, 0x46])),
    ).resolves.toEqual([]);
    expect(mockDoc.getPage).toHaveBeenCalledTimes(2);
  });
});
