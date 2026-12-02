import * as vscode from 'vscode';
import { endpointClient, type LlmClient } from '../core/llm';
import { isSafeUrl } from '../core/util';
import { SECRET_KEYS, type SecretStore } from '../core/store';

/** SecretStorage keeps keys in the OS keychain. They never touch settings.json, the repo or the audit log. */
export class VsSecrets implements SecretStore {
  constructor(private readonly s: vscode.SecretStorage) {}
  async get(k: string) { return this.s.get(k); }
  async set(k: string, v: string) { await this.s.store(k, v); }
  async delete(k: string) { await this.s.delete(k); }
}

export const settings = () => vscode.workspace.getConfiguration('adlcforge');

/** Model for judgment calls, or undefined when mode is off or not usable. The caller wraps it with redaction. */
export function modelProvider(secrets: SecretStore, warn: (m: string) => void): () => Promise<LlmClient | undefined> {
  return async () => {
    const cfg = settings();
    const mode = cfg.get<string>('model.mode', 'off');
    if (mode === 'copilot') {
      return {
        async complete(system, user) {
          const models = await vscode.lm.selectChatModels({});
          if (!models.length) throw new Error('No VS Code language model is available. Sign in to a model provider such as GitHub Copilot, or switch adlcforge.model.mode.');
          const res = await models[0].sendRequest([vscode.LanguageModelChatMessage.User(`${system}\n\n${user}`)], {});
          let text = '';
          for await (const chunk of res.text) text += chunk;
          return text;
        },
      };
    }
    if (mode === 'endpoint') {
      const url = cfg.get<string>('model.endpoint', '').trim();
      const name = cfg.get<string>('model.name', '').trim();
      const key = await secrets.get(SECRET_KEYS.model);
      if (!url || !name || !key) { warn('Model endpoint, name or key is missing. Run "adlcforge: Set model endpoint key" and fill the model settings.'); return undefined; }
      if (!isSafeUrl(url)) { warn('The model endpoint must use https (http is only allowed for localhost).'); return undefined; }
      return endpointClient(url, name, key);
    }
    return undefined;
  };
}
