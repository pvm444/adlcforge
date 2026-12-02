import { answerQuestion } from './questions';
import type { Assumption, Question } from './types';

export interface PackQuestion { id: string; module: string; role: string; prompt: string; evidence: string[]; options: { id: string; text: string }[] }
export interface QuestionPack { version: 1; packId: string; project: string; generatedAt: string; role?: string; questions: PackQuestion[] }
export interface AnswerFile { version: 1; packId: string; answeredBy: string; answers: { questionId: string; optionId: string; detail?: string }[] }

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildPack(questions: Question[], project: string, role?: string, now = new Date()): QuestionPack {
  const open = questions.filter((q) => q.status === 'open' && (!role || q.role === role));
  return {
    version: 1, packId: `pack-${now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}${role ? '-' + role.toLowerCase().replace(/[^a-z0-9]+/g, '-') : ''}`,
    project, generatedAt: now.toISOString(), role,
    questions: open.map((q) => ({
      id: q.id, module: q.module, role: q.role, prompt: q.prompt,
      evidence: q.evidence.map((e) => (e.excerpt ? `${e.ref}: ${e.excerpt}` : e.ref)),
      options: q.options.map((o) => ({ id: o.id, text: o.text })),
    })),
  };
}

/** A self-contained HTML form. No server needed: the stakeholder answers, downloads a JSON file and sends it back. */
export function packToHtml(pack: QuestionPack): string {
  const data = JSON.stringify(pack).replace(/</g, '\\u003c');
  const qs = pack.questions.map((q) => `
<fieldset data-q="${esc(q.id)}"><legend><span class="mod">${esc(q.module)}</span> ${esc(q.prompt)}</legend>
${q.evidence.length ? `<details><summary>Evidence from the code</summary><pre>${esc(q.evidence.join('\n'))}</pre></details>` : ''}
${q.options.map((o) => `<label><input type="radio" name="${esc(q.id)}" value="${esc(o.id)}"> ${esc(o.text)}</label>`).join('\n')}
<label class="detail">Anything to add? <textarea name="detail-${esc(q.id)}" rows="2"></textarea></label></fieldset>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Questions for ${esc(pack.project)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#16181D}fieldset{border:1px solid #C9CCD3;border-radius:10px;margin:0 0 1rem;padding:1rem}legend{font-weight:600;padding:0 .4rem}.mod{background:#16181D;color:#fff;border-radius:999px;padding:2px 10px;font-size:12px;margin-right:6px}label{display:block;padding:8px 6px;cursor:pointer}textarea{width:100%;font:inherit}pre{white-space:pre-wrap;background:#F4F5F7;padding:8px;border-radius:6px}button{font:inherit;font-weight:600;padding:10px 18px;border:0;border-radius:8px;background:#E4002B;color:#fff;cursor:pointer}input[type=text]{font:inherit;padding:6px;width:18rem}</style></head><body>
<h1>Questions for ${esc(pack.project)}</h1>
<p>${pack.role ? `For: <strong>${esc(pack.role)}</strong>. ` : ''}Pick the closest answer to each question. If you are not sure, choose that option and it will go to someone else. Nothing is sent from this page: you download a file and return it to the analyst.</p>
<p><label>Your name <input type="text" id="who" autocomplete="name"></label></p>
${qs}
<p><button type="button" id="dl">Download my answers</button></p>
<script>
const PACK=${data};
document.getElementById('dl').addEventListener('click',function(){
  var who=document.getElementById('who').value.trim();
  if(!who){alert('Please enter your name.');return;}
  var answers=[];
  PACK.questions.forEach(function(q){
    var el=document.querySelector('input[name="'+q.id+'"]:checked');
    if(!el)return;
    var d=document.querySelector('textarea[name="detail-'+q.id+'"]');
    answers.push({questionId:q.id,optionId:el.value,detail:d&&d.value.trim()?d.value.trim():undefined});
  });
  var out={version:1,packId:PACK.packId,answeredBy:who,answers:answers};
  var blob=new Blob([JSON.stringify(out,null,2)],{type:'application/json'});
  var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='answers-'+PACK.packId+'.json';a.click();
});
</script></body></html>`;
}

export interface ImportResult { applied: number; skipped: string[]; errors: string[]; questions: Question[]; assumptions: Assumption[] }

export function validateAnswerFile(x: any): AnswerFile {
  if (!x || typeof x !== 'object' || x.version !== 1) throw new Error('Not an adlcforge answers file (version 1).');
  if (typeof x.packId !== 'string' || typeof x.answeredBy !== 'string' || !x.answeredBy.trim()) throw new Error('The answers file must name who answered.');
  if (!Array.isArray(x.answers)) throw new Error('The answers file has no answers list.');
  return { version: 1, packId: x.packId, answeredBy: x.answeredBy.trim().slice(0, 80), answers: x.answers.map((a: any) => ({ questionId: String(a.questionId), optionId: String(a.optionId), detail: typeof a.detail === 'string' ? a.detail.slice(0, 2000) : undefined })) };
}

/** Apply a returned answers file. Unknown questions, bad options and already-answered questions are reported, never guessed. */
export function importAnswers(file: AnswerFile, questions: Question[], assumptions: Assumption[], commit?: string): ImportResult {
  let qs = [...questions]; let as = [...assumptions];
  const skipped: string[] = []; const errors: string[] = []; let applied = 0;
  for (const ans of file.answers) {
    const i = qs.findIndex((q) => q.id === ans.questionId);
    if (i < 0) { errors.push(`Unknown question ${ans.questionId}`); continue; }
    const q = qs[i];
    if (q.status !== 'open') { skipped.push(`${q.id} was already ${q.status}`); continue; }
    if (!q.options.some((o) => o.id === ans.optionId)) { errors.push(`Question ${q.id} has no option "${ans.optionId}"`); continue; }
    const r = answerQuestion(q, ans.optionId, ans.detail, file.answeredBy, as, commit);
    qs[i] = r.question; as = r.assumptions; applied++;
  }
  return { applied, skipped, errors, questions: qs, assumptions: as };
}
