/**
 * PDF text extraction with pdfjs-dist only (no canvas, no native modules), so it also works inside the bundled extension.
 * The worker is imported statically and handed over via globalThis, because pdfjs would otherwise load it by a dynamic path
 * that a bundler cannot see.
 */
const MAX_PAGES = 400;

function stubRenderingGlobals(): void {
  // Text extraction never draws, but pdfjs probes for these browser classes when it loads.
  const g = globalThis as Record<string, unknown>;
  for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) if (typeof g[name] === 'undefined') g[name] = class { constructor(..._a: unknown[]) { /* not used for text */ } };
}

export async function pdfToText(buf: Buffer): Promise<string> {
  stubRenderingGlobals();
  // pdfjs prints a harmless warning about an optional canvas polyfill when it loads; keep it out of the host log.
  const warn = console.warn; console.warn = (...a: unknown[]) => { if (!/polyfill|require. function/.test(String(a[0]))) warn(...a); };
  let worker: any; let pdfjs: any;
  try {
    worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs' as string);
    (globalThis as any).pdfjsWorker = { WorkerMessageHandler: worker.WorkerMessageHandler };
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs' as string);
  } finally { console.warn = warn; }
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  try {
    const pages: string[] = [];
    for (let i = 1; i <= Math.min(doc.numPages, MAX_PAGES); i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let line = ''; const lines: string[] = [];
      for (const it of content.items as { str?: string; hasEOL?: boolean }[]) {
        if (typeof it.str !== 'string') continue;
        line += it.str;
        if (it.hasEOL) { lines.push(line); line = ''; }
      }
      if (line) lines.push(line);
      pages.push(lines.join('\n'));
      page.cleanup();
    }
    const note = doc.numPages > MAX_PAGES ? `\n\n[adlcforge read the first ${MAX_PAGES} of ${doc.numPages} pages]` : '';
    return pages.join('\n\n') + note;
  } finally { await doc.destroy(); }
}
