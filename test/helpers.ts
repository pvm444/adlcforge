import * as http from 'node:http';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface MockServer { url: string; requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[]; close(): Promise<void> }

export async function mockServer(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void): Promise<MockServer> {
  const requests: MockServer['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(() => r())) };
}

export const json = (res: http.ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
};

export async function tmpDir(prefix = 'adlcforge-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function write(root: string, rel: string, content: string): Promise<void> {
  const f = path.join(root, rel);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, content);
}

/** Create a small brownfield git repo with two modules, tests and issue-keyed commits. */
export async function makeRepo(): Promise<string> {
  const root = await tmpDir('adlcforge-repo-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  g('init', '-q');
  g('config', 'user.email', 'dev@example.com'); g('config', 'user.name', 'Dev');
  await write(root, 'src/invoicing/totals.py', 'ROUNDING_PRECISION = 2\n');
  await write(root, 'tests/billing/test_retry.py', 'def test_x():\n    pass\n');
  await write(root, 'AGENTS.md', '# Agents\nRun `npm test` to check.\n');
  g('add', '-A'); g('commit', '-q', '-m', 'initial scaffold');
  await write(root, 'src/billing/retry.py', 'MAX_ATTEMPTS = 3\nRETRY_DELAY_HOURS = 6\n\ndef charge():\n    pass\n');
  await write(root, 'src/billing/refunds.py', 'DAILY_REFUND_LIMIT = 500\n');
  await write(root, 'src/billing/README.md', '# Billing\n');
  g('add', '-A'); g('commit', '-q', '-m', 'PAY-101 add billing retry');
  await write(root, 'src/invoicing/totals.py', 'ROUNDING_PRECISION = 2\n# changed\n');
  g('add', '-A'); g('commit', '-q', '-m', 'tidy invoicing without a key');
  return root;
}
