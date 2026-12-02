import * as vscode from 'vscode';
import type { Service } from '../core/service';
import { LEVEL_NAMES } from '../core/types';

type Make = () => Service | undefined;

class Tree implements vscode.TreeDataProvider<vscode.TreeItem> {
  private ev = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.ev.event;
  constructor(private readonly items: () => Promise<vscode.TreeItem[]>) {}
  refresh(): void { this.ev.fire(); }
  getTreeItem(i: vscode.TreeItem) { return i; }
  async getChildren() { try { return await this.items(); } catch { return []; } }
}

const item = (label: string, description: string, tooltip: string, command: string, icon: string): vscode.TreeItem => {
  const t = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  t.description = description; t.tooltip = tooltip; t.iconPath = new vscode.ThemeIcon(icon);
  t.command = { command, title: label };
  return t;
};

export function registerTrees(ctx: vscode.ExtensionContext, make: Make): { refresh: () => void } {
  const modules = new Tree(async () => {
    const s = make(); const a = s && (await s.store.readLatestAssessment());
    if (!a) return [];
    return a.modules.map((m) => item(m.name, `L${m.level} ${LEVEL_NAMES[m.level]} · ${m.access}`, [`Score ${m.overall}`, ...m.caps.map((c) => c.reason)].join('\n'), 'adlcforge.openDashboard', m.level >= 4 ? 'pass' : m.level >= 2 ? 'warning' : 'error'));
  });
  const gaps = new Tree(async () => {
    const s = make(); const a = s && (await s.store.readLatestAssessment());
    return (a?.gaps ?? []).slice(0, 25).map((g) => item(g.title, `${g.module} · ${g.kind}`, g.why, 'adlcforge.openDashboard', g.kind === 'stakeholder' ? 'comment-discussion' : g.kind === 'engineering' ? 'tools' : 'checklist'));
  });
  const questions = new Tree(async () => {
    const s = make(); const qs = s ? await s.store.readQuestions() : [];
    return qs.filter((q) => q.status !== 'answered').map((q) => item(q.prompt, `${q.module} · ${q.role}`, q.prompt, 'adlcforge.openInterview', 'question'));
  });
  const assumptions = new Tree(async () => {
    const s = make(); const list = s ? await s.store.readAssumptions() : [];
    const icon: Record<string, string> = { approved: 'verified', pending_review: 'eye', open: 'circle-outline', conflict: 'error', stale: 'history' };
    return list.filter((a) => !a.facet).map((a) => item(`${a.id} ${a.statement}`, `${a.module} · ${a.status}`, a.statement, 'adlcforge.openRegister', icon[a.status] ?? 'circle-outline'));
  });
  for (const [id, t] of [['adlcforge.modules', modules], ['adlcforge.gaps', gaps], ['adlcforge.questions', questions], ['adlcforge.assumptions', assumptions]] as const) {
    ctx.subscriptions.push(vscode.window.registerTreeDataProvider(id, t));
  }
  return { refresh: () => [modules, gaps, questions, assumptions].forEach((t) => t.refresh()) };
}
