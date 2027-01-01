export interface ActiveRotationTransition {
  readonly rotationId: string;
  readonly sessionGen: number;
  unauthorizedObserved: boolean;
}

/**
 * Strict one-shot Desktop session rotation coordinator for the renderer.
 *
 * When the Desktop bridge exposes the state channel (`hasStateProtocol === true`):
 * - Only a `started` transition's EXACT `rotationId` on the EXACT `sessionGen`
 *   may complete via `consumeRotated`, strictly once.
 * - Timeout, `failed`, active revoke, pairing reset, or a newer `started` round
 *   permanently invalidates the old `rotationId`.
 * - Missing, wrong, late, or duplicate `rotationId` payloads NEVER write a token
 *   and NEVER interrupt another valid in-flight rotation.
 * - Legacy fallback without `rotationId` is permitted ONLY when `hasStateProtocol === false`.
 */
export class RendererSessionRotationGuard {
  private active: ActiveRotationTransition | null = null;
  private readonly retiredIds = new Set<string>();

  private retire(rotationId: string): void {
    this.retiredIds.add(rotationId);
    // Bound memory while retaining recent IDs against late/duplicate replay.
    if (this.retiredIds.size > 128) {
      const oldest = this.retiredIds.values().next().value;
      if (oldest !== undefined) this.retiredIds.delete(oldest);
    }
  }

  getActive(): Readonly<ActiveRotationTransition> | null {
    return this.active;
  }

  hasActiveTransition(currentSessionGen: number): boolean {
    return this.active !== null && this.active.sessionGen === currentSessionGen;
  }

  begin(rotationId: string, currentSessionGen: number): boolean {
    const id = rotationId.trim();
    if (!id || id.length > 128 || this.retiredIds.has(id)) {
      return false;
    }
    if (this.active) {
      if (this.active.rotationId === id) {
        return false;
      }
      this.retire(this.active.rotationId);
    }
    this.active = {
      rotationId: id,
      sessionGen: currentSessionGen,
      unauthorizedObserved: false,
    };
    return true;
  }

  markUnauthorizedObserved(currentSessionGen: number): boolean {
    if (!this.active || this.active.sessionGen !== currentSessionGen) {
      return false;
    }
    this.active.unauthorizedObserved = true;
    return true;
  }

  fail(
    rotationId: string,
    currentSessionGen: number,
  ): { readonly matched: boolean; readonly shouldResetToPairing: boolean } {
    const id = rotationId.trim();
    if (!id) return { matched: false, shouldResetToPairing: false };
    this.retire(id);
    if (!this.active || this.active.rotationId !== id) {
      // Wrong/old failed event MUST NOT interrupt a newer active rotation.
      return { matched: false, shouldResetToPairing: false };
    }
    const shouldResetToPairing =
      this.active.unauthorizedObserved && this.active.sessionGen === currentSessionGen;
    this.active = null;
    return { matched: true, shouldResetToPairing };
  }

  timeout(
    rotationId: string,
    currentSessionGen: number,
  ): { readonly matched: boolean; readonly shouldResetToPairing: boolean } {
    return this.fail(rotationId, currentSessionGen);
  }

  invalidateActive(): void {
    if (this.active) {
      this.retire(this.active.rotationId);
      this.active = null;
    }
  }

  consumeRotated(input: {
    readonly hasStateProtocol: boolean;
    readonly token: string;
    readonly rotationId?: string;
    readonly currentSessionGen: number;
    readonly isLoggedOut: boolean;
  }): { readonly accepted: true; readonly token: string } | { readonly accepted: false } {
    const token = typeof input.token === 'string' ? input.token.trim() : '';
    if (!token.startsWith('qhs_')) {
      return { accepted: false };
    }

    if (!input.hasStateProtocol) {
      // Legacy bridge without state protocol: allow direct rotated token delivery.
      this.invalidateActive();
      return { accepted: true, token };
    }

    const id = typeof input.rotationId === 'string' ? input.rotationId.trim() : '';
    if (!id || this.retiredIds.has(id)) {
      return { accepted: false };
    }
    if (
      input.isLoggedOut
      || !this.active
      || this.active.rotationId !== id
      || this.active.sessionGen !== input.currentSessionGen
    ) {
      // Missing/wrong/late/replayed rotationId MUST NOT write token or disturb an active round.
      return { accepted: false };
    }

    // Consume strictly once.
    this.retire(id);
    this.active = null;
    return { accepted: true, token };
  }
}
