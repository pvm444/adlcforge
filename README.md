# adlcforge

Brownfield context maturity for VS Code. It scores how well a codebase's context supports AI-assisted delivery, collects the missing business knowledge from stakeholders, and hands only approved context to your BMAD layers.

It reads code, git history, Jira, Sonar, coverage reports and uploaded functional documents. It scores six dimensions (verification, security, legibility, documentation, intent, agent-facing context), assigns each module a level from L0 (Opaque) to L5 (Self-sustaining), and sets what agents may do there: read-only analysis, review required, or story-level changes.

![adlcforge in VS Code, dark theme: sidebar with modules and assumptions, billing code in the editor, and the stakeholder conversation in the chat panel](docs/vscode-chat.png)

*Concept illustration with sample data (acme-payments). The extension runs the stakeholder interview in a panel or an offline pack; agent chat only calls the read-only tools today, so the chat-style interview shown here is a planned direction.*

## Install

```
code --install-extension adlcforge-0.1.0.vsix
```

Needs VS Code 1.95 or later and a trusted workspace (the extension is disabled in untrusted ones). Single-folder workspaces only.

## First run

1. **adlcforge: Initialise project.** Detects modules from your folders and writes `.adlcforge/config.json`. Edit it to fix module paths, set `criticality`, or list `stakeholders` per module.
2. **adlcforge: Connect Jira** and **Connect Sonar.** Each asks for the URL, project keys and an API key. Keys go to the OS keychain through VS Code SecretStorage. They are never written to settings, the repo, the audit log or a prompt. A connection test runs straight away.
3. **adlcforge: Sync Jira, Sonar and git**, which also assesses. Coverage reports listed under `coverageReports` in the config (lcov or Cobertura) are read too.
4. Open the **dashboard.** Then **Generate questions** for what a scan cannot know.

### Jira and Sonar access

| | Jira Cloud | Jira Data Center | Sonar |
|---|---|---|---|
| Key | API token + account email | Personal access token | User token |
| Needs | Browse projects | Browse projects | Browse on the project |

Read-only permissions are enough. adlcforge never writes to either system. Only `https` URLs are accepted (`http` for localhost only).

## The workflow

**Interview.** Questions are routed by role. Answer in the panel, or export an offline HTML pack, send it to a stakeholder, and import the answers file they send back. Answers become draft assumptions and stay *pending review*.

**Approve.** An analyst approves items in the assumptions register (or with *Approve to BMAD*). Only approved items count as facts. Conflicts and stale items stay in the register until someone resolves them.

**Upload hub.** Add supplier or business documents (pdf, docx, xlsx, md, txt, csv, json, html) against modules. With a model enabled, adlcforge extracts business rules from them and compares them with the code. Every model finding must quote text that really appears in the source, or it is dropped.

**Write to BMAD.** *Write approved context to BMAD folders* writes into the folders your BMAD config resolves (the four TOML layers are merged; defaults are used if BMAD is not installed):

| File | Folder | For |
|---|---|---|
| `functional-kb/<module>.md`, `open-decisions.md` | project knowledge | Analysis and planning agents (Mary, John, Sally) |
| `context-maturity/report.md` | project knowledge | Everyone |
| `adlcforge-gap-stories.md` | planning artifacts | Planning (John) |
| `adlcforge-preflight-<story>.md` | implementation artifacts | Implementation (Amelia) |
| `adlcforge-release-refresh-<date>.md` | implementation artifacts | Release and retro |
| `.adlcforge/proposals/agents-block.md` | in `.adlcforge` | Input for `bmad-project-context` |

adlcforge never edits `AGENTS.md`. It prepares a proposal for `bmad-project-context` to apply. Generated files carry a `generated-by: adlcforge` marker. adlcforge never overwrites a file a person wrote, never follows a symlink out of the workspace, and rewrites a module's knowledge file to a stub when its rules stop being approved, so a stale fact does not linger.

**Per release.** *Run per-release refresh* re-syncs, re-checks whether the code behind each assumption changed (those become stale and drop out of the knowledge base), re-assesses, and writes a delta.

## For agents

Three read-only language model tools are registered, so Copilot agent mode and other tool-calling agents can check before changing code: `adlcforge_context_level`, `adlcforge_assumptions` and `adlcforge_preflight`. They return an explicit "no assessment yet" rather than guessing.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `adlcforge.model.mode` | `off` | `off`, `copilot` (VS Code language models) or `endpoint` (OpenAI-compatible URL you control; key from *Set model endpoint key*) |
| `adlcforge.model.endpoint`, `.name` | empty | Endpoint base URL and model name |
| `adlcforge.redaction.enabled` | `true` | Redact emails, card numbers, IBANs, phone numbers, IPs, bearer tokens and secrets before any model call |
| `adlcforge.sync.maxJiraIssues` | 5000 | Newest first |
| `adlcforge.sync.gitLookbackDays` | 365 | History read for issue-to-commit links |

With the model off, scoring, questions, the register and BMAD output all still work. Only document analysis is skipped. In `copilot` mode, redacted text goes to whichever provider backs your VS Code models; check that this is acceptable for your documents.

## Where data lives

`.adlcforge/` holds reviewable files (config, assumptions, questions, assessments, audit log). `.adlcforge/local/` holds raw Jira and Sonar pulls, uploaded files and extracted text. It is git-ignored because it can contain sensitive data. Commit the rest so the register is shared.

## Known limits

Be aware of these before relying on it.

- **Not run against live systems.** The Jira and Sonar clients are tested against mock servers built from the public API documentation. Field names and paging may differ on your version or configuration; use *Test connections*, then check the first sync's detail in the *adlcforge* output channel.
- **Not run in a real VS Code window.** Panels, trees, the status bar and the language model tools were checked by loading the extension against a stub of the VS Code API and by unit tests of the HTML, not by clicking through it. Expect cosmetic and interaction rough edges.
- **Scoring is untuned.** Weights (25/20/15/15/15/10), level thresholds and caps are reasoned defaults, not calibrated on real projects. Override them under `scoring` in the config.
- **Model paths** (Copilot and endpoint) are tested with fake clients only.
- Scanned (image-only) PDFs have no text and are reported as such. There is no OCR.
- The MCP server wrapper for non-VS Code agents is not built.

## Development

```
npm install
npm test          # unit and integration tests, plus a bundled-build parse check
npm run typecheck
npm run build     # bundles to out/extension.js
npm run package   # builds the .vsix
```
