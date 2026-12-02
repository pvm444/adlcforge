import { build, context } from 'esbuild';
const watch = process.argv.includes('--watch');
const opts = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'out/extension.js',
  external: ['vscode'],
  sourcemap: true,
  minify: !watch,
  logLevel: 'info',
};
if (watch) { const ctx = await context(opts); await ctx.watch(); } else { await build(opts); }
