import type {
  GitHubUserBindingRef,
  ProtectedTokenStore,
  StoredGitHubUserTokenRecord,
} from './types.js';

export function toPublicBindingRef(record: StoredGitHubUserTokenRecord): GitHubUserBindingRef {
  return Object.freeze({
    bindingId: record.bindingId,
    provider: 'github',
    appClientId: record.appClientId,
    sessionId: record.sessionId,
    initiatorId: record.initiatorId,
    humanId: record.humanId,
    humanLogin: record.humanLogin,
    status: record.status,
    authorizedRepositories: Object.freeze([...record.authorizedRepositories]),
    boundAt: record.boundAt,
    expiresAt: record.expiresAt,
    reauthReason: record.reauthReason,
  });
}

// Isolated in-memory protected store for service internals and isolated tests.
// Secrets stay inside the private Map closure and are never exposed via enumeration or JSON serialization.
export function createInMemoryProtectedTokenStore(): ProtectedTokenStore {
  const records = new Map<string, StoredGitHubUserTokenRecord>();

  return {
    put(record: StoredGitHubUserTokenRecord): void {
      records.set(record.bindingId, Object.freeze({
        ...record,
        authorizedRepositories: Object.freeze([...record.authorizedRepositories]),
      }));
    },

    replace(oldBindingId: string, nextRecord: StoredGitHubUserTokenRecord): boolean {
      const existing = records.get(oldBindingId);
      if (
        !existing ||
        existing.sessionId !== nextRecord.sessionId ||
        existing.initiatorId !== nextRecord.initiatorId ||
        existing.humanId !== nextRecord.humanId
      ) {
        return false;
      }
      records.delete(oldBindingId);
      records.set(nextRecord.bindingId, Object.freeze({
        ...nextRecord,
        authorizedRepositories: Object.freeze([...nextRecord.authorizedRepositories]),
      }));
      return true;
    },

    get(bindingId: string): StoredGitHubUserTokenRecord | undefined {
      return records.get(bindingId);
    },

    findBySession(sessionId: string): StoredGitHubUserTokenRecord | undefined {
      for (const record of records.values()) {
        if (record.sessionId === sessionId && record.status !== 'unbound') {
          return record;
        }
      }
      return undefined;
    },

    markReauthRequired(bindingId: string, reason: string): GitHubUserBindingRef | undefined {
      const existing = records.get(bindingId);
      if (!existing) return undefined;
      const updated: StoredGitHubUserTokenRecord = Object.freeze({
        ...existing,
        status: 'reauth_required',
        reauthReason: reason,
      });
      records.set(bindingId, updated);
      return toPublicBindingRef(updated);
    },

    addAuthorizedRepository(bindingId: string, repository: string): GitHubUserBindingRef | undefined {
      const existing = records.get(bindingId);
      if (!existing) return undefined;
      const normalized = repository.toLowerCase();
      const hasRepo = existing.authorizedRepositories.some((repo) => repo.toLowerCase() === normalized);
      const authorizedRepositories = hasRepo
        ? existing.authorizedRepositories
        : Object.freeze([...existing.authorizedRepositories, repository]);
      const updated: StoredGitHubUserTokenRecord = Object.freeze({
        ...existing,
        authorizedRepositories,
      });
      records.set(bindingId, updated);
      return toPublicBindingRef(updated);
    },

    removeAuthorizedRepository(bindingId: string, repository: string): GitHubUserBindingRef | undefined {
      const existing = records.get(bindingId);
      if (!existing) return undefined;
      const normalized = repository.toLowerCase();
      const authorizedRepositories = Object.freeze(
        existing.authorizedRepositories.filter((repo) => repo.toLowerCase() !== normalized),
      );
      const updated: StoredGitHubUserTokenRecord = Object.freeze({
        ...existing,
        authorizedRepositories,
      });
      records.set(bindingId, updated);
      return toPublicBindingRef(updated);
    },

    delete(bindingId: string): boolean {
      return records.delete(bindingId);
    },

    listRefs(): GitHubUserBindingRef[] {
      return Array.from(records.values(), toPublicBindingRef);
    },
  };
}
