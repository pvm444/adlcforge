/** Webview HTML builders. Pure functions: all text that came from code, Jira or documents is escaped here. */
export const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const CSS = `
:root{color-scheme:light dark}
body{font:13px/1.5 var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:16px 20px;max-width:1100px;margin:0 auto}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px;border-bottom:1px solid var(--vscode-panel-border);padding-bottom:4px}h3{font-size:13px;margin:12px 0 4px}
.muted{color:var(--vscode-descriptionForeground)}.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.card{border:1px solid var(--vscode-panel-border);border-radius:6px;padding:10px 12px;margin:8px 0;background:var(--vscode-sideBar-background)}
.pill{display:inline-block;border-radius:10px;padding:0 8px;font-size:11px;border:1px solid var(--vscode-panel-border)}
.l0,.l1{background:#8b2d2d33}.l2{background:#a8761f33}.l3{background:#7a8a1f33}.l4,.l5{background:#2d8b4a33}
.ok{color:#3fb950}.warn{color:#d29922}.bad{color:#f85149}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--vscode-panel-border);vertical-align:top}
.bar{height:6px;background:var(--vscode-panel-border);border-radius:3px;min-width:80px}.bar>i{display:block;height:6px;border-radius:3px;background:var(--vscode-progressBar-background)}
button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;border-radius:3px;padding:4px 10px;cursor:pointer;margin:2px 4px 2px 0}
button.sec{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
button:disabled{opacity:.5;cursor:default}
textarea,input[type=text],select{width:100%;box-sizing:border-box;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,var(--vscode-panel-border));padding:4px;font:inherit}
label.opt{display:block;padding:4px 6px;border-radius:4px;cursor:pointer}label.opt:hover{background:var(--vscode-list-hoverBackground)}
code,.ev{font-family:var(--vscode-editor-font-family);font-size:12px}.ev{display:block;padding:2px 6px;border-left:3px solid var(--vscode-panel-border);margin:2px 0;white-space:pre-wrap}
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el || el.disabled) return;
  const scope = el.closest('[data-scope]'); const fields = {};
  if (scope) scope.querySelectorAll('[data-field]').forEach((f) => {
    const k = f.dataset.field;
    if (f.type === 'radio') { if (f.checked) fields[k] = f.value; }
    else if (f.type === 'checkbox') { if (!fields[k]) fields[k] = []; if (f.checked) fields[k].push(f.value); }
    else fields[k] = f.value;
  });
  vscode.postMessage({ act: el.dataset.act, id: el.dataset.id, fields });
});
document.addEventListener('change', (e) => { const el = e.target.closest('[data-change]'); if (el) vscode.postMessage({ act: el.dataset.change, id: el.dataset.id, fields: { value: el.value } }); });
`;

export function shell(title: string, body: string, nonce: string, cspSource: string): string {
  const csp = `default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src ${cspSource} data:;`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style></head><body>${body}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
}

export const pillLevel = (level: number, name: string): string => `<span class="pill l${level}">L${level} ${esc(name)}</span>`;
export const btn = (act: string, label: string, id?: string, sec = false): string => `<button class="${sec ? 'sec' : ''}" data-act="${esc(act)}"${id ? ` data-id="${esc(id)}"` : ''}>${esc(label)}</button>`;
export const bar = (pct: number | null): string => pct == null ? '<span class="muted">no data</span>' : `<div class="bar" title="${Math.round(pct)}"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div>`;
