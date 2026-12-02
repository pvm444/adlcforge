import type { ModuleConfig, UploadRecord } from '../core/types';
import { btn, esc } from './html';

export function uploadsBody(uploads: UploadRecord[], modules: ModuleConfig[], modelOn: boolean): string {
  const rows = uploads.map((u) => `<div class="card"><b>${esc(u.name)}</b> <span class="muted">${esc(u.supplier)} · ${u.chars.toLocaleString()} chars · ${esc(u.status)}${u.error ? ' · ' + esc(u.error) : ''}</span>
<div class="muted">Modules: ${u.modules.map(esc).join(', ') || 'none'}${u.analysedAt ? ` · analysed ${esc(u.analysedAt.slice(0, 10))}` : ''}</div>
${u.findings.map((f) => `<div><span class="pill">${esc(f.kind)}</span> ${esc(f.module)}: ${esc(f.text)} <span class="muted">(${esc(f.confidence)})</span></div>`).join('')}
${btn('analyse', 'Analyse', u.id, !modelOn)}${btn('remove', 'Remove', u.id, true)}</div>`).join('');
  return `<h1>Upload hub</h1><p class="muted">Functional documents from suppliers or the business. Files are copied to a git-ignored folder. ${modelOn ? 'Analysis sends redacted text to your configured model.' : 'Model judgments are off, so documents are stored and counted but not analysed. Set <code>adlcforge.model.mode</code> to enable analysis.'}</p>
<div class="card" data-scope="new"><b>Add documents</b>
<input type="text" data-field="supplier" placeholder="Supplier or source (for example Acme Billing, Finance)">
<div class="muted">Applies to modules:</div>${modules.map((m) => `<label class="opt"><input type="checkbox" data-field="modules" value="${esc(m.name)}"> ${esc(m.name)}</label>`).join('')}
${btn('pick', 'Choose files…')}</div>
<h2>Uploaded (${uploads.length})</h2>${rows || '<p class="muted">Nothing uploaded yet.</p>'}`;
}
