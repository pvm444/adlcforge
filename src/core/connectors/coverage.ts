import { toPosix } from '../util';

export interface FileCoverage { path: string; lines: number; covered: number }

/** lcov: SF:<path>, DA:<line>,<hits>. */
export function parseLcov(text: string): FileCoverage[] {
  const out: FileCoverage[] = [];
  let cur: FileCoverage | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('SF:')) { cur = { path: toPosix(line.slice(3)), lines: 0, covered: 0 }; }
    else if (line.startsWith('DA:') && cur) { const hits = Number(line.slice(3).split(',')[1]); cur.lines++; if (hits > 0) cur.covered++; }
    else if (line === 'end_of_record' && cur) { out.push(cur); cur = undefined; }
  }
  return out;
}

/** Cobertura XML: <class filename="..."><lines><line number="1" hits="2"/>. */
export function parseCobertura(xml: string): FileCoverage[] {
  const byFile = new Map<string, FileCoverage>();
  const classRe = /<class\b[^>]*\bfilename="([^"]+)"[^>]*>([\s\S]*?)<\/class>/g;
  let m: RegExpExecArray | null;
  while ((m = classRe.exec(xml))) {
    const file = toPosix(m[1]);
    const rec = byFile.get(file) ?? { path: file, lines: 0, covered: 0 };
    const lineRe = /<line\b[^>]*\bhits="(\d+)"[^>]*>/g;
    let l: RegExpExecArray | null;
    const seen = new Set<string>();
    const lineNumRe = /<line\b[^>]*\bnumber="(\d+)"[^>]*\bhits="(\d+)"[^>]*>|<line\b[^>]*\bhits="(\d+)"[^>]*\bnumber="(\d+)"[^>]*>/g;
    while ((l = lineNumRe.exec(m[2]))) {
      const num = l[1] ?? l[4]; const hits = Number(l[2] ?? l[3]);
      if (seen.has(num)) continue; seen.add(num);
      rec.lines++; if (hits > 0) rec.covered++;
    }
    void lineRe;
    byFile.set(file, rec);
  }
  return [...byFile.values()];
}

export function parseCoverage(name: string, text: string): FileCoverage[] {
  return /\.xml$/i.test(name) || text.trimStart().startsWith('<') ? parseCobertura(text) : parseLcov(text);
}

/** Map report paths onto known repository files; match by suffix when the report uses other roots. */
export function mapCoverage(items: FileCoverage[], known: string[]): FileCoverage[] {
  const set = new Set(known);
  return items.map((it) => {
    let p = it.path.replace(/^\.\//, '');
    if (set.has(p)) return { ...it, path: p };
    const hit = known.find((k) => k.endsWith('/' + p) || p.endsWith('/' + k));
    if (hit) return { ...it, path: hit };
    p = p.replace(/^[A-Za-z]:/, '');
    return { ...it, path: p };
  });
}
