import type { Assessment } from '../core/types';
import { LEVEL_NAMES } from '../core/types';
import { bar, btn, esc, pillLevel } from './html';

export interface DashboardData {
  projectName: string;
  assessment?: Assessment;
  metrics?: { total: number; approved: number; stale: number; conflicts: number; answerRate: number; openQuestions: number };
}

export function dashboardBody(d: DashboardData): string {
  const a = d.assessment;
  if (!a) return `<h1>${esc(d.projectName)}</h1><p class="muted">No assessment yet.</p><p>${btn('assess', 'Run assessment')}</p>`;
  const src = a.sources.map((s) => `<tr><td>${esc(s.name)}</td><td class="${s.status === 'Ready' ? 'ok' : s.status === 'Partial' ? 'warn' : 'bad'}">${esc(s.status)}</td><td class="muted">${esc(s.detail)}</td></tr>`).join('');
  const dims = a.dims.map((x) => `<tr><td>${esc(x.name)}</td><td>${x.weight}%</td><td>${bar(x.score)}</td><td>${Math.round(x.score)}</td><td class="muted">${esc(x.confidence)}</td><td class="muted">${esc(x.signal)}</td></tr>`).join('');
  const mods = a.modules.map((m) => `<tr><td><b>${esc(m.name)}</b></td><td>${pillLevel(m.level, LEVEL_NAMES[m.level])}${m.rawLevel !== m.level ? ` <span class="muted">(scored L${m.rawLevel}, capped)</span>` : ''}</td><td>${m.overall}</td><td>${esc(m.access)}</td><td class="muted">${m.caps.map((c) => esc(c.reason)).join('<br>')}</td><td>${m.openQuestions}</td></tr>`).join('');
  const gaps = a.gaps.slice(0, 15).map((g) => `<tr><td>${esc(g.module)}</td><td>${esc(g.kind)}</td><td>${esc(g.title)}<div class="muted">${esc(g.why)}</div></td></tr>`).join('');
  const caps = a.caps.length ? `<div class="card"><b>Project caps</b><ul>${a.caps.map((c) => `<li>L${c.level} cap: ${esc(c.reason)}</li>`).join('')}</ul></div>` : '';
  const next = a.nextLevelNeeds.length ? `<div class="card"><b>To reach L${Math.min(5, a.level + 1)}</b><ul>${a.nextLevelNeeds.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : '';
  const m = d.metrics;
  const reg = m ? `<p class="muted">Register: ${m.total} item(s), ${m.approved} approved, ${m.stale} stale, ${m.conflicts} in conflict. Questions: ${m.openQuestions} open, ${Math.round(m.answerRate * 100)}% answered.</p>` : '';
  return `<h1>${esc(d.projectName)} ${pillLevel(a.level, a.levelName)}</h1>
<p class="muted">Score ${a.overall}/100 at commit <code>${esc(a.commit.slice(0, 7))}</code>, assessed ${esc(a.assessedAt.slice(0, 16).replace('T', ' '))}. Thresholds and weights are defaults and have not been tuned on real projects.</p>
<div class="row">${btn('sync', 'Sync and assess')}${btn('assess', 'Re-assess (no sync)', undefined, true)}${btn('questions', 'Generate questions', undefined, true)}${btn('writeBmad', 'Write approved context to BMAD', undefined, true)}${btn('refresh', 'Release refresh', undefined, true)}${btn('report', 'Export report', undefined, true)}</div>
${reg}${caps}${next}
<h2>Sources</h2><table>${src}</table>
<h2>Dimensions</h2><table><tr><th>Dimension</th><th>Weight</th><th></th><th>Score</th><th>Confidence</th><th>Signal</th></tr>${dims}</table>
<h2>Modules</h2><table><tr><th>Module</th><th>Level</th><th>Score</th><th>Agent access</th><th>Caps</th><th>Open questions</th></tr>${mods}</table>
<h2>Top gaps</h2><table><tr><th>Module</th><th>Who</th><th>Gap</th></tr>${gaps || '<tr><td colspan=3 class="muted">None.</td></tr>'}</table>`;
}
