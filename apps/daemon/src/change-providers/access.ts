import { createHash } from 'node:crypto';
import type { ChangeAccess } from '../change-flow/contracts.js';
import { createChangeProvider, type Binding } from './index.js';

type Scope = Omit<Parameters<ChangeAccess['authorize']>[0], 'assertCurrent'>;

// The host resolves live session and task grants. No user-supplied identity or credentials.
export interface ChangeBroker {
  resolve(scope: Scope): { bindingId: string; humanLogin: string; binding: Binding } | undefined;
  pollMs?: number;
  writeTimeoutMs?: number;
}

export function createChangeAccess(broker: ChangeBroker): ChangeAccess {
  return {
    pollMs: broker.pollMs,
    writeTimeoutMs: broker.writeTimeoutMs,
    authorize({ assertCurrent, ...scope }) {
      const grant = broker.resolve(scope);
      if (!grant || typeof grant.bindingId !== 'string' || !grant.bindingId.trim()) return;
      const { binding, humanLogin } = grant;
      const { ref, executorProfileId } = scope;
      const resolvedMergeMode = binding.mergeIdentityMode ?? 'agent_profile';
      if (binding.provider !== ref.provider || binding.repository !== ref.repository ||
          binding.number !== ref.number || binding.executorProfileId !== executorProfileId ||
          (scope.mergeIdentityMode !== undefined && resolvedMergeMode !== scope.mergeIdentityMode) ||
          (resolvedMergeMode === 'human' && ref.provider !== 'github') ||
          (binding.gitlabOrigin !== undefined && binding.gitlabOrigin !== 'https://gitlab.com')) return;
      // Pin immutable platform IDs and merge policy even if the host reuses a grant label.
      const bindingId = createHash('sha256').update(JSON.stringify([
        grant.bindingId, binding.repositoryId, binding.humanId, binding.executorId,
        binding.githubMergeMethod, resolvedMergeMode, scope.mergePolicyRevision ?? 0,
      ])).digest('hex');
      const provider = createChangeProvider(binding, operation => {
        if (operation !== scope.action) throw new Error('wrong operation');
        assertCurrent();
      });
      return { humanLogin, bindingId, provider };
    },
  };
}
