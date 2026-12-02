import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { build } from 'esbuild';
import { extractText } from '../src/core/connectors/parsers';
import { tmpDir } from './helpers';

const fx = (n: string) => path.join(__dirname, 'fixtures', n);

test('pdf and docx parse from source', async () => {
  const pdf = await extractText('rules.pdf', await fs.readFile(fx('rules.pdf')));
  assert.equal(pdf.status, 'parsed'); assert.match(pdf.text, /retried at most 3 times/);
  const docx = await extractText('rules.docx', await fs.readFile(fx('rules.docx')));
  assert.equal(docx.status, 'parsed'); assert.match(docx.text, /retry failed payments/);
});

// The extension ships as one esbuild bundle. A dependency that works in tests can still break once bundled
// (this happened with pdf-parse, which needs a native canvas module), so parse the fixtures from a real bundle too.
test('pdf and docx also parse from the bundled build', async () => {
  const dir = await tmpDir();
  const entry = path.join(dir, 'entry.ts');
  await fs.writeFile(entry, `import { extractText } from ${JSON.stringify(path.resolve(__dirname, '../src/core/connectors/parsers'))};
import { promises as fs } from 'node:fs';
(async () => { const out: any = {}; for (const f of process.argv.slice(2)) { const r = await extractText(f, await fs.readFile(f)); out[f.split('/').pop()!] = r; } console.log(JSON.stringify(out)); })();`);
  const outfile = path.join(dir, 'bundle.js');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', target: 'node20', outfile, logLevel: 'silent', minify: true, absWorkingDir: path.resolve(__dirname, '..') });
  const stdout = execFileSync(process.execPath, [outfile, fx('rules.pdf'), fx('rules.docx')], { encoding: 'utf8' });
  const r = JSON.parse(stdout.trim().split('\n').pop()!);
  assert.equal(r['rules.pdf'].status, 'parsed', r['rules.pdf'].error);
  assert.match(r['rules.pdf'].text, /retried at most 3 times/);
  assert.equal(r['rules.docx'].status, 'parsed', r['rules.docx'].error);
});
