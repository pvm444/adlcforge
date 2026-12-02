import type { Evidence, Question } from '../core/types';
import { btn, esc } from './html';

const ev = (e: Evidence): string => `<span class="ev">${esc(e.kind)}: ${esc(e.ref)}${e.excerpt ? `\n${esc(e.excerpt)}` : ''}</span>`;

export function interviewBody(questions: Question[], role: string | undefined, roles: string[]): string {
  const open = questions.filter((q) => q.status !== 'answered' && (!role || q.role === role));
  const done = questions.filter((q) => q.status === 'answered' && (!role || q.role === role));
  const filter = `<select data-change="role"><option value="">All roles</option>${roles.map((r) => `<option value="${esc(r)}"${r === role ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select>`;
  const card = (q: Question): string => `<div class="card" data-scope="${esc(q.id)}">
<div class="muted">${esc(q.id)} · ${esc(q.module)} · for ${esc(q.role)} · ${esc(q.kind)}</div>
<h3>${esc(q.prompt)}</h3>${q.evidence.slice(0, 4).map(ev).join('')}
${q.options.map((o) => `<label class="opt"><input type="radio" name="${esc(q.id)}" data-field="option" value="${esc(o.id)}"${q.answer?.optionId === o.id ? ' checked' : ''}> ${esc(o.text)}${o.effects.length ? `<div class="muted">${o.effects.map(esc).join(' · ')}</div>` : ''}</label>`).join('')}
<textarea data-field="detail" rows="2" placeholder="Optional detail, for example the source of the rule">${esc(q.answer?.detail ?? '')}</textarea>
<input type="text" data-field="by" placeholder="Answered by (name)" value="${esc(q.answer?.answeredBy ?? '')}">
<div>${btn('answer', q.status === 'answered' ? 'Update answer' : 'Save answer', q.id)}<select data-field="role" style="width:auto"><option value="">Send to another role…</option>${roles.map((r) => `<option>${esc(r)}</option>`).join('')}</select>${btn('reassign', 'Send', q.id, true)}</div></div>`;
  return `<h1>Interview</h1><p class="muted">Answers become draft assumptions. Nothing reaches BMAD until an analyst approves it in the register.</p>
<div class="row">${filter}${btn('exportPack', 'Export offline pack' + (role ? ` for ${role}` : ''), undefined, true)}${btn('importAnswers', 'Import answers file', undefined, true)}</div>
<h2>Open (${open.length})</h2>${open.map(card).join('') || '<p class="muted">Nothing open.</p>'}
<h2>Answered (${done.length})</h2>${done.map(card).join('') || '<p class="muted">None yet.</p>'}`;
}
