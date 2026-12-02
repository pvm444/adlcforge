import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { errMsg } from '../core/util';
import { shell } from '../ui/html';

export interface PanelMsg { act: string; id?: string; fields: Record<string, unknown> }

/** One webview per kind. HTML is rendered from state on every change, so there is no client-side state to drift. */
export class PanelHost {
  private panel?: vscode.WebviewPanel;
  constructor(
    private readonly kind: string,
    private readonly title: string,
    private readonly body: () => Promise<string>,
    private readonly handlers: Record<string, (m: PanelMsg) => Promise<void>>,
    private readonly extensionUri: vscode.Uri,
  ) {}

  async show(): Promise<void> {
    if (this.panel) { this.panel.reveal(); await this.render(); return; }
    this.panel = vscode.window.createWebviewPanel(`adlcforge.${this.kind}`, this.title, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: false, localResourceRoots: [this.extensionUri] });
    this.panel.onDidDispose(() => { this.panel = undefined; });
    this.panel.webview.onDidReceiveMessage(async (raw: unknown) => {
      const m = parseMsg(raw);
      const fn = m && this.handlers[m.act];
      if (!m || !fn) return;                       // unknown actions are ignored, never executed
      try { await fn(m); } catch (e) { void vscode.window.showErrorMessage(`adlcforge: ${errMsg(e)}`); }
      await this.render();
    });
    await this.render();
  }

  async render(): Promise<void> {
    if (!this.panel) return;
    const nonce = randomBytes(16).toString('base64');
    let html: string;
    try { html = await this.body(); } catch (e) { html = `<h1>${this.title}</h1><p>${errMsg(e).replace(/[<>&]/g, '')}</p>`; }
    this.panel.webview.html = shell(this.title, html, nonce, this.panel.webview.cspSource);
  }
}

function parseMsg(raw: unknown): PanelMsg | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.act !== 'string' || r.act.length > 40) return undefined;
  if (r.id !== undefined && (typeof r.id !== 'string' || r.id.length > 80)) return undefined;
  const fields = r.fields && typeof r.fields === 'object' ? (r.fields as Record<string, unknown>) : {};
  return { act: r.act, id: r.id as string | undefined, fields };
}

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
export const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
