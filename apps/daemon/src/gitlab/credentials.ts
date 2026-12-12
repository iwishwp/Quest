import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRole, GitLabProviderConfigView, SaveGitLabConfigInput } from '@quest/protocol';

export interface StoredGitLabCredentials {
  baseUrl: string;
  projectId: string;
  personalPat?: string;
  roleBotTokens: Record<string, string>;
}

const DEFAULT_CREDS: StoredGitLabCredentials = {
  baseUrl: '',
  projectId: '',
  roleBotTokens: {},
};

/**
 * Local 0600 credential store for self-hosted GitLab personal PAT and per-role Bot tokens.
 * Raw secrets are never returned over the HTTP/WS API.
 */
export class GitLabCredentialStore {
  private readonly filePath: string;
  private data: StoredGitLabCredentials;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(os.homedir(), '.quest', 'credentials.json');
    this.data = this.load();
  }

  private load(): StoredGitLabCredentials {
    try {
      if (!fs.existsSync(this.filePath)) return { ...DEFAULT_CREDS, roleBotTokens: {} };
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredGitLabCredentials>;
      return {
        baseUrl: parsed.baseUrl ?? '',
        projectId: parsed.projectId ?? '',
        personalPat: parsed.personalPat,
        roleBotTokens: { ...(parsed.roleBotTokens ?? {}) },
      };
    } catch {
      return { ...DEFAULT_CREDS, roleBotTokens: {} };
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  update(input: SaveGitLabConfigInput): void {
    this.data.baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    this.data.projectId = input.projectId.trim();
    if (input.personalPat !== undefined && input.personalPat.trim() !== '') {
      this.data.personalPat = input.personalPat.trim();
    }
    if (input.roleBotTokens) {
      for (const [roleId, token] of Object.entries(input.roleBotTokens)) {
        if (token.trim() !== '') {
          this.data.roleBotTokens[roleId] = token.trim();
        }
      }
    }
    this.save();
  }

  getRaw(): StoredGitLabCredentials {
    return this.data;
  }

  getPersonalPat(): string | undefined {
    return this.data.personalPat;
  }

  getRoleBotToken(roleId: string): string | undefined {
    return this.data.roleBotTokens[roleId];
  }

  getPublicView(roles: AgentRole[]): GitLabProviderConfigView {
    return {
      baseUrl: this.data.baseUrl,
      projectId: this.data.projectId,
      hasPersonalPat: Boolean(this.data.personalPat),
      roleBots: roles
        .filter((r) => Boolean(r.providerBot))
        .map((r) => ({
          roleId: r.id,
          roleName: r.name,
          displayName: r.providerBot!.displayName,
          gitName: r.providerBot!.gitName,
          gitEmail: r.providerBot!.gitEmail,
          configured: Boolean(this.data.roleBotTokens[r.id]),
        })),
    };
  }
}
