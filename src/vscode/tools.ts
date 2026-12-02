import * as vscode from 'vscode';
import { assumptionsFor, contextLevel, preflight } from '../core/agentTools';
import type { Service } from '../core/service';

/** Read-only tools so Copilot agent mode and other agents can check context before changing code. */
export function registerTools(ctx: vscode.ExtensionContext, make: () => Service | undefined): void {
  const text = (s: string) => new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(s)]);
  const env = async () => { const s = make(); if (!s) throw new Error('Open a folder first.'); return s.env(); };
  const reg = (name: string, msg: string, run: (input: any) => Promise<string>) =>
    ctx.subscriptions.push(vscode.lm.registerTool(name, {
      async invoke(options) { try { return text(await run(options.input ?? {})); } catch (e) { return text(`adlcforge could not answer: ${e instanceof Error ? e.message : e}`); } },
      prepareInvocation() { return { invocationMessage: msg }; },
    }));
  reg('adlcforge_context_level', 'Checking context level', async (i) => contextLevel(await env(), { module: typeof i.module === 'string' ? i.module : undefined, path: typeof i.path === 'string' ? i.path : undefined }));
  reg('adlcforge_assumptions', 'Reading approved assumptions', async (i) => (typeof i.module === 'string' && i.module ? assumptionsFor(await env(), i.module) : 'Give a module name.'));
  reg('adlcforge_preflight', 'Running story pre-flight', async (i) => preflight(await env(), Array.isArray(i.paths) ? i.paths.filter((p: unknown): p is string => typeof p === 'string') : []).text);
}
