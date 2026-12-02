import * as path from 'node:path';
import * as vscode from 'vscode';
import { Service } from './core/service';
import { errMsg, isSafeUrl } from './core/util';
import type { Assessment } from './core/types';
import { LEVEL_NAMES } from './core/types';
import { dashboardBody } from './ui/dashboard';
import { interviewBody } from './ui/interview';
import { registerBody } from './ui/register';
import { uploadsBody } from './ui/uploads';
import { modelProvider, settings, VsSecrets } from './vscode/adapters';
import { PanelHost, str, strs } from './vscode/panels';
import { registerTools } from './vscode/tools';
import { registerTrees } from './vscode/trees';
import { SECRET_KEYS } from './core/store';

const root = (): string | undefined => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const secrets = new VsSecrets(context.secrets);
  const out = vscode.window.createOutputChannel('adlcforge');
  context.subscriptions.push(out);
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'adlcforge.openDashboard';
  context.subscriptions.push(status);

  const make = (onProgress?: (m: string) => void): Service | undefined => {
    const r = root(); if (!r) return undefined;
    const cfg = settings();
    return new Service({
      root: r, secrets, onProgress: (m) => { out.appendLine(m); onProgress?.(m); },
      llm: modelProvider(secrets, (m) => void vscode.window.showWarningMessage('adlcforge: ' + m)),
      settings: { maxJiraIssues: cfg.get<number>('sync.maxJiraIssues', 5000), lookbackDays: cfg.get<number>('sync.gitLookbackDays', 365), redaction: cfg.get<boolean>('redaction.enabled', true) },
    });
  };
  const need = (): Service => { const s = make(); if (!s) throw new Error('Open a folder first.'); return s; };

  const trees = registerTrees(context, () => make());
  registerTools(context, () => make());

  const refreshAll = async (): Promise<void> => {
    trees.refresh();
    const s = make(); const a = s && (await s.store.readLatestAssessment().catch(() => undefined));
    await vscode.commands.executeCommand('setContext', 'adlcforge.initialised', !!(s && (await s.store.exists())));
    paintStatus(status, a);
    await Promise.all([dash, interview, register, uploads].map((p) => p.render()));
  };

  let busy = false;
  const run = async <T>(title: string, fn: (s: Service, say: (m: string) => void) => Promise<T>): Promise<T | undefined> => {
    if (busy) { void vscode.window.showInformationMessage('adlcforge is already working on something. Try again when it finishes.'); return undefined; }
    busy = true;
    try {
      return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `adlcforge: ${title}`, cancellable: false }, async (progress) => {
        const say = (m: string) => progress.report({ message: m });
        const s = make(say); if (!s) throw new Error('Open a folder first.');
        return fn(s, say);
      });
    } catch (e) {
      out.appendLine(`[error] ${title}: ${errMsg(e)}`);
      void vscode.window.showErrorMessage(`adlcforge: ${errMsg(e)}`);
      return undefined;
    } finally { busy = false; await refreshAll(); }
  };

  const summariseWrites = (r: { path: string; action: string; reason?: string }[]): string => {
    const by = (a: string) => r.filter((x) => x.action === a).length;
    const skipped = r.filter((x) => x.action === 'skipped');
    return `${by('created')} created, ${by('updated')} updated, ${by('unchanged')} unchanged, ${skipped.length} skipped.${skipped.length ? ' ' + skipped.map((x) => `${x.path}: ${x.reason}`).join('; ') : ''}`;
  };
  const openFile = async (p: string): Promise<void> => { const r = root(); if (!r) return; await vscode.window.showTextDocument(vscode.Uri.file(path.isAbsolute(p) ? p : path.join(r, p))); };

  const doAssess = (sync: boolean) => run(sync ? 'syncing and assessing' : 'assessing', async (s) => { const a = await s.assess({ sync }); void vscode.window.showInformationMessage(`adlcforge: project is L${a.level} ${a.levelName} (${a.overall}/100).`); return a; });
  const doQuestions = () => run('generating questions', async (s) => { const q = await s.generateQuestions(); void vscode.window.showInformationMessage(`adlcforge: ${q.length} new question(s).`); });
  const doWrite = (what?: ('knowledge' | 'report' | 'stories' | 'agents')[]) => run('writing BMAD files', async (s) => { const r = await s.writeBmad(what); void vscode.window.showInformationMessage('adlcforge: ' + summariseWrites(r)); return r; });
  const doRefresh = () => run('release refresh', async (s) => {
    const r = await s.releaseRefresh(); const d = r.delta;
    void vscode.window.showInformationMessage(`adlcforge: score ${d.scoreChange >= 0 ? '+' : ''}${d.scoreChange}, ${d.levelChanges.length} level change(s), ${d.newlyStale.length} newly stale, ${d.newQuestions} new question(s). ${summariseWrites(r.written)}`);
  });

  /* ---------- panels ---------- */
  const uri = context.extensionUri;
  const dash = new PanelHost('dashboard', 'adlcforge dashboard', async () => {
    const s = need(); const cfg = await s.config();
    return dashboardBody({ projectName: cfg.projectName, assessment: await s.store.readLatestAssessment(), metrics: await s.metrics() });
  }, {
    assess: async () => { await doAssess(false); }, sync: async () => { await doAssess(true); }, questions: async () => { await doQuestions(); },
    writeBmad: async () => { await doWrite(); }, refresh: async () => { await doRefresh(); },
    report: async () => { const r = await doWrite(['report']); const f = r?.find((x) => x.action !== 'skipped'); if (f) await openFile(f.path); },
  }, uri);

  let role: string | undefined;
  const interview = new PanelHost('interview', 'adlcforge interview', async () => {
    const s = need(); const cfg = await s.config(); const qs = await s.store.readQuestions();
    const roles = Array.from(new Set([...qs.map((q) => q.role), ...cfg.modules.flatMap((m) => m.stakeholders ?? [])])).sort();
    return interviewBody(qs, role, roles);
  }, {
    role: async (m) => { role = str(m.fields.value); },
    answer: async (m) => {
      const opt = str(m.fields.option); if (!m.id || !opt) { void vscode.window.showWarningMessage('adlcforge: pick an option first.'); return; }
      const s = need(); const by = str(m.fields.by) ?? (await s.actor());
      await s.answer(m.id, opt, str(m.fields.detail), by); await refreshTrees();
    },
    reassign: async (m) => { const r = str(m.fields.role); if (!m.id || !r) { void vscode.window.showWarningMessage('adlcforge: choose a role to send it to.'); return; } await need().reassign(m.id, r); await refreshTrees(); },
    exportPack: async () => {
      const r = await need().exportPack(role); await refreshTrees();
      const pick = await vscode.window.showInformationMessage(`adlcforge: exported ${r.count} question(s). Send the HTML file to the stakeholder; it works offline.`, 'Open in browser', 'Show in folder');
      if (pick === 'Open in browser') await vscode.env.openExternal(vscode.Uri.file(r.htmlPath));
      if (pick === 'Show in folder') await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(r.htmlPath));
    },
    importAnswers: async () => { await importAnswers(); },
  }, uri);

  let regFilter: string | undefined;
  const register = new PanelHost('register', 'adlcforge assumptions', async () => registerBody(await need().store.readAssumptions(), regFilter), {
    status: async (m) => { regFilter = str(m.fields.value); },
    approve: async (m) => {
      if (!m.id) return; const s = need(); const a = (await s.store.readAssumptions()).find((x) => x.id === m.id);
      const ok = await vscode.window.showWarningMessage(`Approve ${m.id}? It becomes a fact for BMAD agents: "${a?.statement ?? ''}"`, { modal: true }, 'Approve');
      if (ok === 'Approve') { await s.approve(m.id); await refreshTrees(); }
    },
    askAgain: async (m) => { if (m.id) { await need().askAgain(m.id); await refreshTrees(); } },
    writeBmad: async () => { await doWrite(); },
  }, uri);

  const uploads = new PanelHost('uploads', 'adlcforge upload hub', async () => {
    const s = need(); const cfg = await s.config(); const inputs = await s.store.readInputs();
    return uploadsBody(await s.store.readUploads(), inputs?.moduleDefs ?? cfg.modules, settings().get<string>('model.mode', 'off') !== 'off');
  }, {
    pick: async (m) => {
      const supplier = str(m.fields.supplier); const mods = strs(m.fields.modules);
      if (!supplier) { void vscode.window.showWarningMessage('adlcforge: enter a supplier or source name first.'); return; }
      if (!mods.length) { void vscode.window.showWarningMessage('adlcforge: tick at least one module.'); return; }
      await addFiles(await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Add to adlcforge', filters: { Documents: ['pdf', 'docx', 'xlsx', 'md', 'txt', 'csv', 'json', 'html', 'htm'] } }), supplier, mods);
    },
    analyse: async (m) => { if (m.id) await run('analysing document', async (s) => { const r = await s.analyse(m.id!); void vscode.window.showInformationMessage('adlcforge: ' + (r.skipped ?? `${r.record.findings.length} finding(s), ${r.newConflicts.length} conflict(s).`)); }); },
    remove: async (m) => { if (m.id) { const ok = await vscode.window.showWarningMessage('Remove this upload and its extracted text?', { modal: true }, 'Remove'); if (ok === 'Remove') await need().removeUpload(m.id); } },
  }, uri);

  const refreshTrees = async (): Promise<void> => { trees.refresh(); await Promise.all([dash, interview, register, uploads].map((p) => p.render())); };

  const addFiles = async (files: vscode.Uri[] | undefined, supplier: string, mods: string[]): Promise<void> => {
    if (!files?.length) return;
    await run('adding documents', async (s) => {
      for (const f of files) { const r = await s.upload(f.fsPath, supplier, mods); void vscode.window.showInformationMessage(`adlcforge: ${r.name}: ${r.status}${r.error ? ' (' + r.error + ')' : ''}`); }
    });
  };

  const importAnswers = async (): Promise<void> => {
    const f = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Import answers', filters: { 'Answer files': ['json'] } });
    if (!f?.[0]) return;
    await run('importing answers', async (s) => {
      const r = await s.importAnswerFile(f[0].fsPath);
      void vscode.window.showInformationMessage(`adlcforge: applied ${r.applied}, skipped ${r.skipped}, ${r.errors.length} error(s).${r.errors.length ? ' ' + r.errors.slice(0, 3).join('; ') : ''}`);
    });
  };

  /* ---------- connection setup ---------- */
  const ask = (prompt: string, opts: Partial<vscode.InputBoxOptions> = {}) => vscode.window.showInputBox({ prompt, ignoreFocusOut: true, ...opts });
  const askUrl = async (prompt: string, current?: string): Promise<string | undefined> => {
    const u = await ask(prompt, { value: current, validateInput: (v) => (isSafeUrl(v.trim()) ? undefined : 'Use https (http only for localhost) so the key is not sent in clear.') });
    return u?.trim().replace(/\/+$/, '');
  };

  const connectJira = async () => {
    const s = need(); await s.init(); const cfg = await s.config();
    const dep = await vscode.window.showQuickPick([{ label: 'Jira Cloud', description: 'email + API token', v: 'cloud' as const }, { label: 'Jira Data Center / Server', description: 'personal access token', v: 'datacenter' as const }], { placeHolder: 'Which Jira?', ignoreFocusOut: true });
    if (!dep) return;
    const baseUrl = await askUrl('Jira base URL', cfg.jira?.baseUrl ?? (dep.v === 'cloud' ? 'https://your-site.atlassian.net' : undefined)); if (!baseUrl) return;
    let email: string | undefined;
    if (dep.v === 'cloud') { email = await ask('Atlassian account email', { value: cfg.jira?.email }); if (!email) return; }
    const keys = await ask('Jira project keys, comma separated (for example PAY,INV)', { value: cfg.jira?.projectKeys.join(','), validateInput: (v) => (/^[A-Za-z][A-Za-z0-9_]*(\s*,\s*[A-Za-z][A-Za-z0-9_]*)*$/.test(v.trim()) ? undefined : 'Project keys only, like PAY,INV') }); if (!keys) return;
    const token = await ask(dep.v === 'cloud' ? 'Jira API token (stored in your OS keychain)' : 'Personal access token (stored in your OS keychain)', { password: true }); if (!token) return;
    await secrets.set(SECRET_KEYS.jira, token.trim());
    cfg.jira = { deployment: dep.v, baseUrl, email: email?.trim(), projectKeys: keys.split(',').map((k) => k.trim().toUpperCase()), extraJql: cfg.jira?.extraJql };
    await s.store.writeConfig(cfg); await s.store.audit('connect.jira', { deployment: dep.v, baseUrl, projectKeys: cfg.jira.projectKeys });
    await testConnections();
  };

  const connectSonar = async () => {
    const s = need(); await s.init(); const cfg = await s.config();
    const baseUrl = await askUrl('SonarQube or SonarCloud base URL', cfg.sonar?.baseUrl ?? 'https://sonarcloud.io'); if (!baseUrl) return;
    const projectKey = await ask('Sonar project key', { value: cfg.sonar?.projectKey }); if (!projectKey) return;
    const branch = await ask('Branch (leave empty for the main branch)', { value: cfg.sonar?.branch });
    if (branch === undefined) return;
    const token = await ask('Sonar user token (stored in your OS keychain)', { password: true }); if (!token) return;
    await secrets.set(SECRET_KEYS.sonar, token.trim());
    cfg.sonar = { baseUrl, projectKey: projectKey.trim(), branch: branch.trim() || undefined };
    await s.store.writeConfig(cfg); await s.store.audit('connect.sonar', { baseUrl, projectKey: cfg.sonar.projectKey });
    await testConnections();
  };

  const testConnections = async () => {
    await run('testing connections', async (s) => {
      const r = await s.testConnections();
      const lines = Object.entries(r).map(([k, v]) => `${k}: ${v!.ok ? 'OK' : 'failed'}. ${v!.detail}${v!.hint ? ' ' + v!.hint : ''}${v!.expiresAt ? ` Token expires ${v!.expiresAt}.` : ''}`);
      if (!lines.length) { void vscode.window.showInformationMessage('adlcforge: no connections configured yet.'); return; }
      out.appendLine(lines.join('\n'));
      const bad = Object.values(r).some((v) => !v!.ok);
      void (bad ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)('adlcforge: ' + lines.join(' | '));
    });
  };

  /* ---------- commands ---------- */
  const cmd = (id: string, fn: (...a: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...a) => { try { await fn(...a); } catch (e) { void vscode.window.showErrorMessage(`adlcforge: ${errMsg(e)}`); } }));
  cmd('adlcforge.init', async () => { await run('initialising', async (s) => { const c = await s.init(); void vscode.window.showInformationMessage(`adlcforge: found ${c.modules.length} module(s): ${c.modules.map((m) => m.name).join(', ')}. Edit .adlcforge/config.json to adjust them.`); }); });
  cmd('adlcforge.connectJira', connectJira);
  cmd('adlcforge.connectSonar', connectSonar);
  cmd('adlcforge.connectModel', async () => {
    const k = await ask('API key for your model endpoint (stored in your OS keychain)', { password: true }); if (!k) return;
    await secrets.set(SECRET_KEYS.model, k.trim()); void vscode.window.showInformationMessage('adlcforge: model key saved. Set adlcforge.model.mode to "endpoint" and fill adlcforge.model.endpoint and adlcforge.model.name.');
  });
  cmd('adlcforge.testConnections', testConnections);
  cmd('adlcforge.sync', () => doAssess(true));
  cmd('adlcforge.assess', () => doAssess(false));
  cmd('adlcforge.openDashboard', () => dash.show());
  cmd('adlcforge.openUploads', () => uploads.show());
  cmd('adlcforge.addToUploads', async (u?: vscode.Uri) => {
    const s = need(); const cfg = await s.config(); const inputs = await s.store.readInputs();
    const files = u ? [u] : await vscode.window.showOpenDialog({ canSelectMany: true });
    if (!files?.length) return;
    const supplier = await ask('Supplier or source of this document (for example Acme Billing, Finance)'); if (!supplier?.trim()) return;
    const mods = await vscode.window.showQuickPick((inputs?.moduleDefs ?? cfg.modules).map((m) => m.name), { canPickMany: true, placeHolder: 'Which modules does it describe?', ignoreFocusOut: true });
    if (mods?.length) await addFiles(files, supplier.trim(), mods);
  });
  cmd('adlcforge.generateQuestions', doQuestions);
  cmd('adlcforge.openInterview', () => interview.show());
  cmd('adlcforge.exportQuestionPack', async () => { await interview.show(); });
  cmd('adlcforge.importAnswers', importAnswers);
  cmd('adlcforge.openRegister', () => register.show());
  cmd('adlcforge.approveToBmad', async () => {
    const s = need(); const pending = (await s.store.readAssumptions()).filter((a) => a.status === 'pending_review' && !a.facet);
    if (!pending.length) { void vscode.window.showInformationMessage('adlcforge: nothing is waiting for approval.'); return; }
    const picked = await vscode.window.showQuickPick(pending.map((a) => ({ label: a.id, description: a.module, detail: a.statement, a })), { canPickMany: true, placeHolder: 'Approve which items as facts for BMAD agents?', ignoreFocusOut: true });
    if (!picked?.length) return;
    for (const p of picked) await s.approve(p.a.id);
    await doWrite(['knowledge']);
  });
  cmd('adlcforge.writeBmadOutputs', () => doWrite());
  cmd('adlcforge.prepareAgentsProposal', async () => { const r = await doWrite(['agents']); const f = r?.find((x) => x.action !== 'skipped'); if (f) await openFile(f.path); });
  cmd('adlcforge.releaseRefresh', doRefresh);
  cmd('adlcforge.exportReport', async () => { const r = await doWrite(['report']); const f = r?.find((x) => x.action !== 'skipped'); if (f) await openFile(f.path); });

  /* ---------- keep views in step with files on disk ---------- */
  const r0 = root();
  if (r0) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(r0, '.adlcforge/*.json'));
    let t: NodeJS.Timeout | undefined;
    const soon = () => { clearTimeout(t); t = setTimeout(() => void refreshAll(), 300); };
    w.onDidChange(soon); w.onDidCreate(soon); w.onDidDelete(soon);
    context.subscriptions.push(w);
  }
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('adlcforge')) void refreshAll(); }));
  await refreshAll();
}

function paintStatus(item: vscode.StatusBarItem, a?: Assessment): void {
  if (!a) { item.hide(); return; }
  item.text = `$(shield) L${a.level} ${LEVEL_NAMES[a.level]} · ${a.overall}`;
  item.tooltip = `adlcforge: project context level L${a.level}. Click to open the dashboard.`;
  item.show();
}

export function deactivate(): void { /* nothing to clean up; disposables are registered on the context */ }
