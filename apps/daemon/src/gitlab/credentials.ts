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

export const GITLAB_PERSONAL_PAT_RETIRED_CODE = 'personal_pat_retired';
export const GITLAB_PERSONAL_PAT_RETIRED_MESSAGE =
  '已停用本地保存 GitLab 个人 PAT；新 PR/MR 审批与合入需使用隔离授权';

export class GitLabPersonalPatRetiredError extends Error {
  readonly code = GITLAB_PERSONAL_PAT_RETIRED_CODE;
  readonly status = 403;

  constructor(message = GITLAB_PERSONAL_PAT_RETIRED_MESSAGE) {
    super(message);
    this.name = 'GitLabPersonalPatRetiredError';
  }
}

export function hasNonEmptyPersonalPat(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'string') return true;
  return value.trim() !== '';
}

/**
 * Local 0600 credential store for self-hosted GitLab project settings and per-role Bot tokens.
 * Legacy personal PAT entries are preserved read-only for compatibility; writing new personal PATs is retired.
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
    if (hasNonEmptyPersonalPat((input as { personalPat?: unknown }).personalPat)) {
      throw new GitLabPersonalPatRetiredError();
    }
    const nextBaseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '';
    const nextProjectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
    const nextRoleBotTokens = { ...this.data.roleBotTokens };
    if (input.roleBotTokens && typeof input.roleBotTokens === 'object') {
      for (const [roleId, token] of Object.entries(input.roleBotTokens)) {
        if (typeof token === 'string' && token.trim() !== '') {
          nextRoleBotTokens[roleId] = token.trim();
        }
      }
    }
    this.data = {
      ...this.data,
      baseUrl: nextBaseUrl,
      projectId: nextProjectId,
      roleBotTokens: nextRoleBotTokens,
    };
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
