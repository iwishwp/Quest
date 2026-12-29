import type { ChangeApproval, ChangeFacts, ChangeRef } from '@quest/protocol';

// Both approve and merge must throw this exact class only for a definitive non-write.
// Generic errors, timeouts and lost responses always require read-only reconciliation.
export class ChangeWriteRejected extends Error {}

export interface ChangeProvider {
  inspect(ref: ChangeRef): Promise<ChangeFacts>;
  approve(change: ChangeFacts): Promise<void>;
  merge(change: ChangeFacts, executorProfileId: string): Promise<void>;
}

// Trusted host only. Resolve live, isolated capabilities for this exact scope.
// The provider must enforce grant validity and platform preconditions at write time.
export interface ChangeAccess {
  authorize(scope: {
    sessionId: string;
    projectId: string;
    taskId: string;
    executorProfileId: string;
    ref: ChangeRef;
    action: 'inspect' | 'approve' | 'merge';
    assertCurrent: () => void;
  }): { provider: ChangeProvider; humanLogin: string; bindingId: string } | undefined;
  pollMs?: number;
  writeTimeoutMs?: number;
}

export interface StoredChange {
  change: ChangeApproval;
  sessionId: string;
  projectId: string;
  humanLogin: string;
  bindingId: string;
  // Private journal. Public approval facts alone never authorize execution.
  intent: 'none' | 'submitted' | 'confirmed' | 'merge_sent';
}

export interface ChangeRequest {
  key: string;
  fingerprint: string;
}
