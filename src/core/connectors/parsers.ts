import JSZip from 'jszip';

export const SUPPORTED_DOC_EXT = ['.md', '.markdown', '.txt', '.csv', '.json', '.html', '.htm', '.xml', '.yaml', '.yml', '.rst', '.docx', '.pdf', '.xlsx'];

const stripTags = (s: string): string => s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
const xmlText = (s: string): string => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

const colIndex = (ref: string): number => { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

export async function xlsxToText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const shared: string[] = [];
  const ss = zip.file('xl/sharedStrings.xml');
  if (ss) {
    const xml = await ss.async('string');
    for (const si of xml.match(/<si\b[\s\S]*?<\/si>/g) ?? []) shared.push(xmlText((si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')));
  }
  const wb = zip.file('xl/workbook.xml');
  const names: string[] = wb ? [...(await wb.async('string')).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => xmlText(m[1])) : [];
  const sheetFiles = Object.keys(zip.files).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f)).sort((a, b) => parseInt(a.replace(/\D/g, '')) - parseInt(b.replace(/\D/g, '')));
  const out: string[] = [];
  for (let i = 0; i < sheetFiles.length; i++) {
    out.push(`Sheet: ${names[i] ?? `Sheet${i + 1}`}`);
    const xml = await zip.file(sheetFiles[i])!.async('string');
    for (const row of xml.match(/<row\b[\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const c of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]; const body = c[2] ?? '';
        const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? '';
        const type = /\bt="([^"]*)"/.exec(attrs)?.[1];
        let val = '';
        if (type === 's') val = shared[Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1])] ?? '';
        else if (type === 'inlineStr') val = xmlText((body.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join(''));
        else val = xmlText(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
        if (ref) cells[colIndex(ref)] = val;
      }
      const line = Array.from(cells, (v) => v ?? '').join('\t').replace(/\s+$/, '');
      if (line) out.push(line);
    }
  }
  return out.join('\n');
}

export interface ParseResult { text: string; status: 'parsed' | 'unsupported' | 'error'; error?: string }

export async function extractText(name: string, buf: Buffer): Promise<ParseResult> {
  const ext = (name.match(/\.[^.]+$/)?.[0] ?? '').toLowerCase();
  try {
    if (['.md', '.markdown', '.txt', '.csv', '.json', '.xml', '.yaml', '.yml', '.rst'].includes(ext)) return { text: buf.toString('utf8'), status: 'parsed' };
    if (ext === '.html' || ext === '.htm') return { text: stripTags(buf.toString('utf8')), status: 'parsed' };
    if (ext === '.docx') {
      const mammoth = await import('mammoth');
      const r = await mammoth.extractRawText({ buffer: buf });
      return { text: r.value, status: 'parsed' };
    }
    if (ext === '.pdf') {
      const { pdfToText } = await import('./pdf');
      return { text: await pdfToText(buf), status: 'parsed' };
    }
    if (ext === '.xlsx') return { text: await xlsxToText(buf), status: 'parsed' };
    return { text: '', status: 'unsupported', error: `Unsupported file type ${ext || '(none)'}. Supported: ${SUPPORTED_DOC_EXT.join(', ')}` };
  } catch (e) {
    return { text: '', status: 'error', error: (e as Error).message };
  }
}
