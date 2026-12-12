import type { WorkItemRef } from '@quest/protocol';
import { GitLabCredentialStore } from './credentials.js';

export class GitLabPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitLabPermissionError';
  }
}

/**
 * Self-hosted GitLab REST API v4 client enforcing strict role identity separation:
 * - Coder Bot token: push & open Draft MR
 * - Reviewer Bot token: post MR review comments
 * - Human personal PAT ONLY: final Approve & Merge (Bot tokens are strictly forbidden)
 */
export class GitLabService {
  constructor(
    private readonly creds: GitLabCredentialStore,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  private getProjectApiBase(): string {
    const raw = this.creds.getRaw();
    if (!raw.baseUrl || !raw.projectId) {
      throw new Error('GitLab baseUrl 与 projectId 尚未配置');
    }
    return `${raw.baseUrl}/api/v4/projects/${encodeURIComponent(raw.projectId)}`;
  }

  private async requestJson<T>(url: string, method: string, token: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        'PRIVATE-TOKEN': token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`GitLab API ${method} ${url} failed (${res.status}): ${errText}`);
    }
    return (await res.json()) as T;
  }

  async createDraftMergeRequest(opts: {
    roleId: string;
    sourceBranch: string;
    targetBranch?: string;
    title: string;
    description?: string;
  }): Promise<WorkItemRef> {
    const botToken = this.creds.getRoleBotToken(opts.roleId);
    if (!botToken) {
      throw new GitLabPermissionError(`角色 ${opts.roleId} 尚未配置 GitLab Bot Token`);
    }
    const base = this.getProjectApiBase();
    const draftTitle = opts.title.startsWith('Draft:') ? opts.title : `Draft: ${opts.title}`;
    const created = await this.requestJson<{ iid: number; title: string; web_url?: string }>(
      `${base}/merge_requests`,
      'POST',
      botToken,
      {
        source_branch: opts.sourceBranch,
        target_branch: opts.targetBranch ?? 'main',
        title: draftTitle,
        description: opts.description ?? '',
      },
    );
    return {
      providerId: 'gitlab',
      kind: 'mr',
      externalId: String(created.iid),
      number: `!${created.iid}`,
      title: created.title,
      url: created.web_url,
    };
  }

  async postReviewComment(opts: { roleId: string; mrIid: string; body: string }): Promise<{ noteId: number }> {
    const botToken = this.creds.getRoleBotToken(opts.roleId);
    if (!botToken) {
      throw new GitLabPermissionError(`角色 ${opts.roleId} 尚未配置 GitLab Bot Token`);
    }
    const base = this.getProjectApiBase();
    const note = await this.requestJson<{ id: number }>(
      `${base}/merge_requests/${encodeURIComponent(opts.mrIid)}/notes`,
      'POST',
      botToken,
      { body: opts.body },
    );
    return { noteId: note.id };
  }

  /**
   * Final Approve & Merge strictly requires the human's personal PAT.
   * Bot tokens are never accepted on this path.
   */
  async approveAndMergeMergeRequest(opts: { mrIid: string }): Promise<{ merged: boolean; mrIid: string }> {
    const personalPat = this.creds.getPersonalPat();
    if (!personalPat) {
      throw new GitLabPermissionError('最终 Approve & Merge 强制要求配置你的个人 GitLab PAT（禁止使用 Bot Token）');
    }
    const base = this.getProjectApiBase();

    // Best-effort approve (GitLab Free/CE may return 404/405 for approvals endpoint)
    try {
      await this.fetchImpl(`${base}/merge_requests/${encodeURIComponent(opts.mrIid)}/approve`, {
        method: 'POST',
        headers: { 'PRIVATE-TOKEN': personalPat },
      });
    } catch {
      // Proceed to merge
    }

    await this.requestJson(
      `${base}/merge_requests/${encodeURIComponent(opts.mrIid)}/merge`,
      'PUT',
      personalPat,
      { should_remove_source_branch: false },
    );
    return { merged: true, mrIid: opts.mrIid };
  }
}
