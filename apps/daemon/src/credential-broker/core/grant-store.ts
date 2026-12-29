import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import type { GrantState, OneTimeGrantRecord } from './types.js';

export interface MintGrantInput
  extends Omit<OneTimeGrantRecord, 'grantId' | 'state' | 'createdAtMs' | 'updatedAtMs' | 'reasonCode'> {}

export interface GrantJournal {
  readonly brokerEpochId: string;
  reconcileOnStartup(brokerEpochId: string, nowMs: number): void;
  hasBlockingRecord(scopeKey: string): OneTimeGrantRecord | undefined;
  mint(input: MintGrantInput, nowMs: number): OneTimeGrantRecord;
  get(grantId: string): OneTimeGrantRecord | undefined;
  beginConsume(grantId: string, brokerEpochId: string, nowMs: number): OneTimeGrantRecord;
  assertInFlightNotRevokedOrExpired(grantId: string, brokerEpochId: string, nowMs: number): void;
  markConfirmed(grantId: string, nowMs: number): void;
  markRejectedBeforeDispatch(grantId: string, reasonCode: string, nowMs: number): void;
  markUncertain(grantId: string, reasonCode: string, nowMs: number): void;
  revokeByFilter(
    predicate: (record: OneTimeGrantRecord) => boolean,
    reasonCode: string,
    nowMs: number,
  ): number;
  listAll(): readonly OneTimeGrantRecord[];
}

interface PersistedJournalFile {
  version: 1;
  records: OneTimeGrantRecord[];
}

const BLOCKING_STATES: ReadonlySet<GrantState> = new Set(['in_flight', 'uncertain', 'consumed']);

abstract class BaseGrantJournal implements GrantJournal {
  public brokerEpochId: string;
  protected readonly records = new Map<string, OneTimeGrantRecord>();

  constructor(brokerEpochId: string) {
    this.brokerEpochId = brokerEpochId;
  }

  protected abstract persist(): void;

  reconcileOnStartup(brokerEpochId: string, nowMs: number): void {
    this.brokerEpochId = brokerEpochId;
    let changed = false;
    for (const record of this.records.values()) {
      if (record.brokerEpochId === brokerEpochId) continue;
      if (record.state === 'in_flight') {
        // Crash/restart during dispatch: outcome is unknown, never replay.
        record.state = 'uncertain';
        record.updatedAtMs = nowMs;
        record.reasonCode = 'restarted_while_in_flight';
        changed = true;
      } else if (record.state === 'active') {
        // Pre-restart unconsumed one-time write capability must not survive restart.
        record.state = 'revoked';
        record.updatedAtMs = nowMs;
        record.reasonCode = 'invalidated_on_restart';
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  hasBlockingRecord(scopeKey: string): OneTimeGrantRecord | undefined {
    for (const record of this.records.values()) {
      if (record.scopeKey === scopeKey && BLOCKING_STATES.has(record.state)) {
        return { ...record };
      }
    }
    return undefined;
  }

  mint(input: MintGrantInput, nowMs: number): OneTimeGrantRecord {
    const blocking = this.hasBlockingRecord(input.scopeKey);
    if (blocking) {
      throw new ChangeWriteRejected('该版本已存在进行中、已消费或结果未确认的写入授权，禁止重复执行');
    }
    if (input.expiresAtMs <= nowMs) {
      throw new ChangeWriteRejected('一次性授权有效期无效');
    }
    const record: OneTimeGrantRecord = {
      ...input,
      grantId: `qbg_${randomUUID()}`,
      state: 'active',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    this.records.set(record.grantId, record);
    this.persist();
    return { ...record };
  }

  get(grantId: string): OneTimeGrantRecord | undefined {
    const record = this.records.get(grantId);
    return record ? { ...record } : undefined;
  }

  beginConsume(grantId: string, brokerEpochId: string, nowMs: number): OneTimeGrantRecord {
    const record = this.records.get(grantId);
    if (!record) {
      throw new ChangeWriteRejected('一次性写入授权不存在');
    }
    if (record.brokerEpochId !== brokerEpochId) {
      if (record.state === 'active') {
        record.state = 'revoked';
        record.updatedAtMs = nowMs;
        record.reasonCode = 'epoch_mismatch';
        this.persist();
      }
      throw new ChangeWriteRejected('凭据服务已重启，旧写入授权已失效，请重新核实');
    }
    if (record.state !== 'active') {
      throw new ChangeWriteRejected('一次性写入授权已消费、撤销或结果未确认，禁止重放');
    }
    if (nowMs > record.expiresAtMs) {
      record.state = 'expired';
      record.updatedAtMs = nowMs;
      record.reasonCode = 'expired';
      this.persist();
      throw new ChangeWriteRejected('一次性写入授权已过期，请重新确认');
    }
    // Check no sibling grant for the same scopeKey entered a blocking state.
    for (const other of this.records.values()) {
      if (other.grantId !== grantId && other.scopeKey === record.scopeKey && BLOCKING_STATES.has(other.state)) {
        record.state = 'revoked';
        record.updatedAtMs = nowMs;
        record.reasonCode = 'sibling_write_in_progress_or_done';
        this.persist();
        throw new ChangeWriteRejected('该版本已存在进行中或已执行的写入，禁止重复提交');
      }
    }
    // Synchronous atomic transition before any network I/O leaves the broker.
    record.state = 'in_flight';
    record.updatedAtMs = nowMs;
    this.persist();
    return { ...record };
  }

  assertInFlightNotRevokedOrExpired(grantId: string, brokerEpochId: string, nowMs: number): void {
    const record = this.records.get(grantId);
    if (!record || record.state !== 'in_flight') {
      throw new ChangeWriteRejected('一次性写入授权已失效，已阻止发送');
    }
    if (record.brokerEpochId !== brokerEpochId) {
      throw new ChangeWriteRejected('凭据服务已重启，已阻止发送');
    }
    if (record.revokeRequestedReason !== undefined) {
      throw new ChangeWriteRejected('一次性写入授权在发包前已被撤销，已阻止发送');
    }
    if (nowMs > record.expiresAtMs) {
      throw new ChangeWriteRejected('一次性写入授权在发包前已过期，已阻止发送');
    }
  }

  markConfirmed(grantId: string, nowMs: number): void {
    const record = this.records.get(grantId);
    if (!record || record.state !== 'in_flight') return;
    record.state = 'consumed';
    record.updatedAtMs = nowMs;
    record.reasonCode = 'confirmed';
    this.persist();
  }

  markRejectedBeforeDispatch(grantId: string, reasonCode: string, nowMs: number): void {
    const record = this.records.get(grantId);
    if (!record || (record.state !== 'active' && record.state !== 'in_flight')) return;
    record.state = 'revoked';
    record.updatedAtMs = nowMs;
    record.reasonCode = reasonCode;
    this.persist();
  }

  markUncertain(grantId: string, reasonCode: string, nowMs: number): void {
    const record = this.records.get(grantId);
    if (!record || record.state === 'consumed') return;
    record.state = 'uncertain';
    record.updatedAtMs = nowMs;
    record.reasonCode = reasonCode;
    this.persist();
  }

  revokeByFilter(
    predicate: (record: OneTimeGrantRecord) => boolean,
    reasonCode: string,
    nowMs: number,
  ): number {
    let revoked = 0;
    for (const record of this.records.values()) {
      if (!predicate(record)) continue;
      if (record.state === 'active') {
        record.state = 'revoked';
        record.updatedAtMs = nowMs;
        record.reasonCode = reasonCode;
        revoked += 1;
      } else if (record.state === 'in_flight' && record.revokeRequestedReason === undefined) {
        // Record pre-dispatch revocation signal without clearing in_flight state so
        // already-dispatched writes still conservatively reconcile as uncertain on crash.
        record.revokeRequestedReason = reasonCode;
        record.updatedAtMs = nowMs;
        revoked += 1;
      }
    }
    if (revoked > 0) this.persist();
    return revoked;
  }

  listAll(): readonly OneTimeGrantRecord[] {
    return Array.from(this.records.values(), r => ({ ...r }));
  }
}

export class MemoryGrantJournal extends BaseGrantJournal {
  protected persist(): void {
    // In-memory only (for isolated unit tests).
  }
}

export class FileGrantJournal extends BaseGrantJournal {
  private readonly filePath: string;

  constructor(filePath: string, brokerEpochId: string, nowMs = Date.now()) {
    super(brokerEpochId);
    this.filePath = filePath;
    this.loadFromDisk();
    this.reconcileOnStartup(brokerEpochId, nowMs);
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, 'utf8');
    if (!raw.trim()) return;
    const parsed = JSON.parse(raw) as Partial<PersistedJournalFile>;
    if (parsed.version !== 1 || !Array.isArray(parsed.records)) {
      throw new Error('Invalid grant journal format');
    }
    for (const record of parsed.records) {
      if (record && typeof record.grantId === 'string') {
        this.records.set(record.grantId, { ...record });
      }
    }
  }

  protected persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: PersistedJournalFile = {
      version: 1,
      records: Array.from(this.records.values()),
    };
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }
}
