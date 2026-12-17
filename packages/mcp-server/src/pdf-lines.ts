import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/** Maximum PDF pages accepted from a caller-supplied statement (C4). */
export const PDF_MAX_PAGES = 200;

/**
 * Extracts per-line text from a PDF. Lines are grouped by their y position
 * (in stream order) so cells stay together, mirroring the visual layout.
 * PDFs with more than `PDF_MAX_PAGES` pages are rejected before any page
 * is parsed, so a hostile payload cannot make extraction loop unbounded.
 */
export async function extractPdfLines(buffer: Uint8Array): Promise<string[]> {
  const doc = await getDocument({
    data: buffer,
    disableFontFace: true,
    isEvalSupported: false,
    // Keep pdf.js chatter (e.g. standard-font warnings) off stdout: in
    // stdio transport mode stdout is the JSON-RPC channel.
    verbosity: 0,
  }).promise;

  const lines: string[] = [];
  try {
    if (doc.numPages > PDF_MAX_PAGES) {
      throw new Error(`PDF exceeds the maximum of ${PDF_MAX_PAGES} pages.`);
    }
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
