import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { makeRepo } from './helpers';

const pkg = JSON.parse(require('node:fs').readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

/** Minimal stand-in for the vscode module: enough to run activate() and see what it registers. */
function stubVscode(rootDir: string) {
  const commands = new Map<string, (...a: any[]) => any>();
  const tools: string[] = []; const trees: string[] = []; const contexts: Record<string, unknown> = {};
  class EventEmitter { event = () => ({ dispose() {} }); fire() {} dispose() {} }
  class TreeItem { constructor(public label: string, public state?: number) {} }
  class ThemeIcon { constructor(public id: string) {} }
  const disp = { dispose() {} };
  const secretsMap = new Map<string, string>();
  const vscode: any = {
    EventEmitter, TreeItem, ThemeIcon, TreeItemCollapsibleState: { None: 0 }, StatusBarAlignment: { Left: 1 }, ProgressLocation: { Notification: 15 }, ViewColumn: { Active: -1 },
    Uri: { file: (p: string) => ({ fsPath: p }) }, RelativePattern: class { constructor(public b: string, public p: string) {} },
    LanguageModelToolResult: class { constructor(public parts: unknown[]) {} }, LanguageModelTextPart: class { constructor(public value: string) {} },
    LanguageModelChatMessage: { User: (s: string) => ({ s }) },
    workspace: { workspaceFolders: [{ uri: { fsPath: rootDir } }], getConfiguration: () => ({ get: (_k: string, d: unknown) => d }), createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }), onDidChangeConfiguration: () => disp },
    window: {
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }), createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      registerTreeDataProvider: (id: string) => { trees.push(id); return disp; },
      showInformationMessage: async () => undefined, showWarningMessage: async () => undefined, showErrorMessage: async () => undefined,
      withProgress: async (_o: unknown, fn: any) => fn({ report() {} }),
    },
    commands: { registerCommand: (id: string, fn: any) => { commands.set(id, fn); return disp; }, executeCommand: async (c: string, k: string, v: unknown) => { if (c === 'setContext') contexts[k] = v; } },
    lm: { registerTool: (name: string, t: any) => { tools.push(name); (vscode as any)._tools = { ...((vscode as any)._tools ?? {}), [name]: t }; return disp; }, selectChatModels: async () => [] },
  };
  return { vscode, commands, tools, trees, contexts, secretsMap };
}

test('manifest and activation agree: every command, view and tool is registered', async () => {
  const root = await makeRepo();
  const s = stubVscode(root);
  const orig = (Module as any)._load;
  (Module as any)._load = function (req: string, ...rest: unknown[]) { return req === 'vscode' ? s.vscode : orig.call(this, req, ...rest); };
  try {
    const ext = require(process.env.ADLC_BUNDLE ? '../out/extension.js' : '../src/extension');
    const subs: unknown[] = [];
    const store = new Map<string, string>();
    await ext.activate({ subscriptions: subs, extensionUri: { fsPath: root }, secrets: { get: async (k: string) => store.get(k), store: async (k: string, v: string) => void store.set(k, v), delete: async (k: string) => void store.delete(k) } });
    const declared = (pkg.contributes.commands as { command: string }[]).map((c) => c.command).sort();
    assert.deepEqual([...s.commands.keys()].sort(), declared);
    assert.deepEqual([...s.trees].sort(), (pkg.contributes.views.adlcforge as { id: string }[]).map((v) => v.id).sort());
    assert.deepEqual([...s.tools].sort(), (pkg.contributes.languageModelTools as { name: string }[]).map((t) => t.name).sort());

    // a command runs end to end against the stub: init writes the project config
    await s.commands.get('adlcforge.init')!();
    await fs.access(path.join(root, '.adlcforge', 'config.json'));
    assert.equal(s.contexts['adlcforge.initialised'], true);

    // agent tool answers from real state; before any assessment it says so rather than inventing a level
    const t = (s.vscode as any)._tools['adlcforge_context_level'];
    const r = await t.invoke({ input: { module: 'billing' } });
    assert.match(r.parts[0].value, /No assessment exists yet/);
    const bad = await (s.vscode as any)._tools['adlcforge_assumptions'].invoke({ input: {} });
    assert.match(bad.parts[0].value, /module name/i);
  } finally { (Module as any)._load = orig; }
});

test('manifest hygiene', () => {
  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, false);
  assert.equal(pkg.contributes.configuration.properties['adlcforge.model.mode'].default, 'off');
  for (const k of Object.keys(pkg.contributes.configuration.properties)) assert.doesNotMatch(k, /token|key|secret|password/i, `${k} must not hold a secret`);
});
