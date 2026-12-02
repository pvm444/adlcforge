import type { Assumption } from '../core/types';
import { btn, esc } from './html';

const STATUS_CLASS: Record<string, string> = { approved: 'ok', pending_review: 'warn', open: 'muted', conflict: 'bad', stale: 'bad' };

export function registerBody(list: Assumption[], filter: string | undefined): string {
  const facts = list.filter((a) => !a.facet);
  const shown = facts.filter((a) => !filter || a.status === filter);
  const statuses = ['approved', 'pending_review', 'open', 'conflict', 'stale'];
  const sel = `<select data-change="status"><option value="">All statuses</option>${statuses.map((s) => `<option value="${s}"${s === filter ? ' selected' : ''}>${s}</option>`).join('')}</select>`;
  const rows = shown.map((a) => `<tr data-scope="${esc(a.id)}"><td><b>${esc(a.id)}</b></td><td>${esc(a.module)}</td><td>${esc(a.statement)}${a.note ? `<div class="muted">${esc(a.note)}</div>` : ''}${a.evidence.slice(0, 3).map((e) => `<span class="ev">${esc(e.kind)}: ${esc(e.ref)}${e.excerpt ? ' — ' + esc(e.excerpt) : ''}</span>`).join('')}</td><td class="${STATUS_CLASS[a.status] ?? ''}">${esc(a.status)}<div class="muted">${esc(a.confidence)}</div></td><td>${esc(a.source)}<div class="muted">${esc(a.owner)}</div></td><td>${a.status === 'pending_review' ? btn('approve', 'Approve', a.id) : ''}${a.status !== 'open' ? btn('askAgain', 'Ask again', a.id, true) : ''}${a.approvedBy ? `<div class="muted">by ${esc(a.approvedBy)}</div>` : ''}</td></tr>`).join('');
  return `<h1>Assumptions register</h1><p class="muted">Only approved items are written to BMAD. Conflicts and stale items stay here until someone resolves them.</p>
<div class="row">${sel}${btn('writeBmad', 'Write approved context to BMAD', undefined, true)}</div>
<table><tr><th>ID</th><th>Module</th><th>Statement and evidence</th><th>Status</th><th>Source / owner</th><th></th></tr>${rows || '<tr><td colspan=6 class="muted">Nothing to show.</td></tr>'}</table>`;
}
