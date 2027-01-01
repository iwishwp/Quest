import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DesktopConfig } from './config.js';
import { buildSafeDaemonEnv, redactSensitiveText, terminateProcessTree } from './process-utils.js';

export interface ActiveTasksReport {
  activeCount: number;
  activeTaskTitles: string[];
  checkFailed: boolean;
  error?: string;
}

export interface DaemonStartResult {
  baseUrl: string;
  managed: boolean;
  sessionToken?: string;
  sessionId?: string;
}

export interface DaemonManagerOptions {
  config: DesktopConfig;
  fetchImpl?: typeof fetch;
  startupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onSessionInvalidated?: (sessionId?: string) => void;
  onSessionRotationState?: (info: {
    readonly state: 'started' | 'failed';
    readonly rotationId: string;
  }) => void;
  onSessionRotated?: (info: {
    readonly previousSessionId: string;
    readonly sessionId: string;
    readonly token: string;
    readonly rotationId: string;
  }) => void;
}

export interface HumanSessionVerificationResult {
  valid: boolean;
  sessionId?: string;
  revoked?: boolean;
}

interface SnapshotLike {
  tasks?: Array<{ id?: string; title?: string }>;
  sessions?: Array<{ taskId?: string; status?: string; activeTurnId?: string }>;
  messagesByTask?: Record<
    string,
    Array<{
      deliveries?: Array<{ status?: string }>;
    }>
  >;
}

const LISTENING_REGEX = /\[quest-daemon\]\s+listening on\s+(https?:\/\/[^\s]+)/;
const BOOTSTRAP_CODE_REGEX = /\[quest-daemon\]\s+one-time bootstrap code:\s+(qboot_[a-zA-Z0-9_-]+)/;

export function extractActiveTasksFromSnapshot(snapshot: SnapshotLike): {
  activeCount: number;
  activeTaskTitles: string[];
} {
  const titleById = new Map<string, string>();
  for (const task of snapshot.tasks ?? []) {
    if (typeof task.id === 'string') {
      titleById.set(task.id, typeof task.title === 'string' && task.title.trim() ? task.title.trim() : task.id);
    }
  }

  const activeTaskIds = new Set<string>();
  for (const session of snapshot.sessions ?? []) {
    const isWorking = session.status === 'working' || Boolean(session.activeTurnId);
    if (isWorking && typeof session.taskId === 'string') {
      activeTaskIds.add(session.taskId);
    }
  }

  for (const [taskId, messages] of Object.entries(snapshot.messagesByTask ?? {})) {
    for (const message of messages ?? []) {
      for (const delivery of message.deliveries ?? []) {
        if (delivery.status === 'delivering' || delivery.status === 'queued') {
          activeTaskIds.add(taskId);
        }
      }
    }
  }

  const activeTaskTitles = [...activeTaskIds].map((id) => titleById.get(id) ?? id);
  return {
    activeCount: activeTaskIds.size,
    activeTaskTitles,
  };
}

export function resolveStandaloneNodeCommand(
  config: DesktopConfig,
  execPath: string = process.execPath,
  isElectronRuntime: boolean = Boolean((process.versions as Record<string, string | undefined>).electron),
): { command: string; useElectronAsNode: boolean } {
  if (config.nodeBinary) {
    return { command: config.nodeBinary, useElectronAsNode: false };
  }
  const base = path.basename(execPath).toLowerCase();
  if (!isElectronRuntime && (base === 'node' || base === 'node.exe')) {
    return { command: execPath, useElectronAsNode: false };
  }
  return { command: 'node', useElectronAsNode: false };
}

export class DaemonManager {
  private readonly config: DesktopConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly startupTimeoutMs: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly onSessionInvalidated?: (sessionId?: string) => void;
  private readonly onSessionRotationState?: DaemonManagerOptions['onSessionRotationState'];
  private readonly onSessionRotated?: DaemonManagerOptions['onSessionRotated'];

  private child: ChildProcess | null = null;
  private detached = false;
  private managed = false;
  private baseUrl: string | null = null;
  private sessionToken: string | undefined;
  private sessionId: string | undefined;
  private readonly recentLogs: string[] = [];
  private stopPromise: Promise<void> | null = null;

  constructor(opts: DaemonManagerOptions) {
    this.config = opts.config;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 15000;
    this.baseEnv = opts.env ?? process.env;
    this.onSessionInvalidated = opts.onSessionInvalidated;
    this.onSessionRotationState = opts.onSessionRotationState;
    this.onSessionRotated = opts.onSessionRotated;
  }

  getBaseUrl(): string | null {
    return this.baseUrl;
  }

  isManaged(): boolean {
    return this.managed;
  }

  getSessionToken(): string | undefined {
    return this.sessionToken;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  getRecentLogs(): string[] {
    return [...this.recentLogs];
  }

  private pushLog(line: string): void {
    const redacted = redactSensitiveText(line.trimEnd());
    if (!redacted) return;
    this.recentLogs.push(redacted);
    if (this.recentLogs.length > 100) {
      this.recentLogs.shift();
    }
  }

  private async isHealthy(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const res = await this.fetchImpl(`${baseUrl}/api/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { ok?: unknown };
      return body.ok === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async waitForHealth(baseUrl: string, deadlineMs: number): Promise<void> {
    while (Date.now() < deadlineMs) {
      if (await this.isHealthy(baseUrl, 1000)) {
        return;
      }
      if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null)) {
        throw new Error(
          `Quest Daemon exited before becoming healthy (code=${this.child.exitCode}, signal=${this.child.signalCode}). Logs:\n${this.recentLogs.slice(-15).join('\n')}`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for Quest Daemon health at ${baseUrl}`);
  }

  private async exchangeBootstrapCode(
    baseUrl: string,
    code: string,
  ): Promise<{ sessionId: string; token: string }> {
    const res = await this.fetchImpl(`${baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code,
        label: `desktop-${this.config.profile}`,
      }),
    });
    if (!res.ok) {
      const text = redactSensitiveText(await res.text().catch(() => ''));
      throw new Error(`Desktop bootstrap exchange failed (${res.status}): ${text}`);
    }
    const payload = (await res.json()) as { sessionId?: string; token?: string };
    if (!payload.token || !payload.sessionId) {
      throw new Error('Desktop bootstrap exchange returned an invalid payload');
    }
    return { sessionId: payload.sessionId, token: payload.token };
  }

  private spawnDaemonProcess(command: string, useElectronAsNode: boolean): ChildProcess {
    const env = buildSafeDaemonEnv(this.baseEnv, {
      host: this.config.daemonHost,
      port: this.config.daemonPort,
      dbPath: this.config.dbPath,
      credentialsPath: this.config.credentialsPath,
      electronRunAsNode: useElectronAsNode,
    });

    this.detached = this.config.platform !== 'win32';
    return spawn(command, [this.config.daemonEntryPath], {
      cwd: this.config.repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: this.detached,
      windowsHide: true,
    });
  }

  async start(): Promise<DaemonStartResult> {
    const deadlineMs = Date.now() + this.startupTimeoutMs;

    // 1. Explicit external daemon URL: attach without spawning or bypassing pairing.
    if (this.config.externalDaemonUrl) {
      await this.waitForHealth(this.config.externalDaemonUrl, deadlineMs);
      this.baseUrl = this.config.externalDaemonUrl;
      this.managed = false;
      this.sessionToken = undefined;
      this.sessionId = undefined;
      return { baseUrl: this.baseUrl, managed: false };
    }

    // 2. Stable mode: if a healthy daemon is already running on the configured port, attach to it
    //    instead of fighting over the same SQLite database (ADR 0008).
    if (this.config.mode === 'stable' && this.config.daemonPort > 0) {
      const candidateUrl = `http://${this.config.daemonHost}:${this.config.daemonPort}`;
      if (await this.isHealthy(candidateUrl, 800)) {
        this.baseUrl = candidateUrl;
        this.managed = false;
        this.sessionToken = undefined;
        this.sessionId = undefined;
        return { baseUrl: candidateUrl, managed: false };
      }
    }

    // 3. Spawn standalone Node.js daemon process.
    if (!fs.existsSync(this.config.daemonEntryPath)) {
      throw new Error(
        `Quest Daemon entry not found at "${this.config.daemonEntryPath}". Run "npm run build" first.`,
      );
    }
    fs.mkdirSync(path.dirname(this.config.dbPath), { recursive: true });

    const { command, useElectronAsNode } = resolveStandaloneNodeCommand(this.config);
    let child = this.spawnDaemonProcess(command, useElectronAsNode);
    this.child = child;
    this.managed = true;

    const startupState: {
      baseUrl: string | null;
      bootstrapCode: string | null;
      spawnError: Error | null;
    } = {
      baseUrl: null,
      bootstrapCode: null,
      spawnError: null,
    };

    const attachOutputParsers = (proc: ChildProcess) => {
      let stdoutBuf = '';
      let stderrBuf = '';

      proc.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const listenMatch = LISTENING_REGEX.exec(line);
          if (listenMatch?.[1]) {
            startupState.baseUrl = listenMatch[1].replace(/\/+$/, '');
          }
          const bootMatch = BOOTSTRAP_CODE_REGEX.exec(line);
          if (bootMatch?.[1]) {
            startupState.bootstrapCode = bootMatch[1];
          }
          this.pushLog(line);
        }
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) {
          this.pushLog(line);
        }
      });

      proc.on('error', (err) => {
        startupState.spawnError = err;
      });
    };

    attachOutputParsers(child);

    // Wait for spawn or fallback to ELECTRON_RUN_AS_NODE if system `node` is missing.
    while (Date.now() < deadlineMs) {
      if (startupState.spawnError) {
        const err = startupState.spawnError;
        const errCode = (err as NodeJS.ErrnoException).code;
        if (errCode === 'ENOENT' && command === 'node' && !useElectronAsNode) {
          startupState.spawnError = null;
          child = this.spawnDaemonProcess(process.execPath, true);
          this.child = child;
          attachOutputParsers(child);
          continue;
        }
        throw new Error(`Failed to spawn Quest Daemon: ${err.message}`);
      }

      if (startupState.baseUrl && startupState.bootstrapCode) {
        break;
      }

      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Quest Daemon exited during startup (code=${child.exitCode}, signal=${child.signalCode}). Logs:\n${this.recentLogs.slice(-15).join('\n')}`,
        );
      }

      await new Promise((r) => setTimeout(r, 50));
    }

    if (!startupState.baseUrl || !startupState.bootstrapCode) {
      await this.stop();
      throw new Error(
        `Timed out waiting for Quest Daemon startup handshake. Logs:\n${this.recentLogs.slice(-15).join('\n')}`,
      );
    }

    const discoveredBaseUrl = startupState.baseUrl;
    const discoveredBootstrapCode = startupState.bootstrapCode;
    // Drop one-time bootstrap code from state immediately.
    startupState.bootstrapCode = null;

    try {
      await this.waitForHealth(discoveredBaseUrl, deadlineMs);
      const exchanged = await this.exchangeBootstrapCode(discoveredBaseUrl, discoveredBootstrapCode);

      this.baseUrl = discoveredBaseUrl;
      this.sessionToken = exchanged.token;
      this.sessionId = exchanged.sessionId;

      child.once('exit', () => {
        if (this.child === child) {
          const prevSessionId = this.sessionId;
          this.sessionToken = undefined;
          this.sessionId = undefined;
          this.onSessionInvalidated?.(prevSessionId);
        }
      });

      return {
        baseUrl: discoveredBaseUrl,
        managed: true,
        sessionToken: exchanged.token,
        sessionId: exchanged.sessionId,
      };
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  async verifyHumanSession(signal?: AbortSignal): Promise<HumanSessionVerificationResult> {
    if (!this.baseUrl || !this.sessionToken || !this.sessionId) {
      return { valid: false, revoked: true };
    }
    if (this.managed && (!this.child || this.child.exitCode !== null || this.child.signalCode !== null)) {
      const prevSessionId = this.sessionId;
      this.sessionToken = undefined;
      this.sessionId = undefined;
      this.onSessionInvalidated?.(prevSessionId);
      return { valid: false, revoked: true };
    }

    const currentSessionId = this.sessionId;
    const currentToken = this.sessionToken;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { valid: false };
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/auth/grants`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${currentToken}`,
        },
        signal: controller.signal,
      });
      if (res.status === 401 || res.status === 403) {
        if (this.sessionId === currentSessionId) {
          this.sessionToken = undefined;
          this.sessionId = undefined;
          this.onSessionInvalidated?.(currentSessionId);
        }
        return { valid: false, revoked: true };
      }
      if (!res.ok) {
        return { valid: false };
      }
      if (this.sessionId !== currentSessionId) {
        return { valid: false, revoked: true };
      }
      return { valid: true, sessionId: currentSessionId };
    } catch {
      return { valid: false };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async checkActiveTasks(): Promise<ActiveTasksReport> {
    // Unmanaged external daemon is not killed when desktop quits.
    if (!this.managed) {
      return { activeCount: 0, activeTaskTitles: [], checkFailed: false };
    }
    if (!this.baseUrl || !this.sessionToken) {
      return {
        activeCount: 0,
        activeTaskTitles: [],
        checkFailed: true,
        error: 'No active desktop session available to inspect running tasks',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref();
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.sessionToken}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          activeCount: 0,
          activeTaskTitles: [],
          checkFailed: true,
          error: `Snapshot check failed with HTTP ${res.status}`,
        };
      }
      const snapshot = (await res.json()) as SnapshotLike;
      const summary = extractActiveTasksFromSnapshot(snapshot);
      return {
        activeCount: summary.activeCount,
        activeTaskTitles: summary.activeTaskTitles,
        checkFailed: false,
      };
    } catch (err) {
      return {
        activeCount: 0,
        activeTaskTitles: [],
        checkFailed: true,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async readAuthoritativeSnapshot<T = Record<string, unknown>>(signal?: AbortSignal): Promise<T | null> {
    if (!this.baseUrl || !this.sessionToken) return null;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/snapshot`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.sessionToken}`,
        },
        signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  async rotateHumanSession(signal?: AbortSignal): Promise<HumanSessionVerificationResult> {
    if (!this.managed || !this.baseUrl || !this.sessionToken || !this.sessionId) {
      return { valid: false, revoked: true };
    }
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) {
      const prevSessionId = this.sessionId;
      this.sessionToken = undefined;
      this.sessionId = undefined;
      this.onSessionInvalidated?.(prevSessionId);
      return { valid: false, revoked: true };
    }

    const previousSessionId = this.sessionId;
    const currentToken = this.sessionToken;
    const rotationId = randomUUID();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    timer.unref();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { valid: false };
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Explicitly announce trusted rotation transition BEFORE revoking old token on Daemon
    // so in-flight old HTTP 401 / WS 4001 responses never wipe same-user drafts.
    this.onSessionRotationState?.({ state: 'started', rotationId });
    let completed = false;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/auth/sessions/rotate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${currentToken}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          if (this.sessionId === previousSessionId) {
            this.sessionToken = undefined;
            this.sessionId = undefined;
            this.onSessionInvalidated?.(previousSessionId);
          }
          return { valid: false, revoked: true };
        }
        return { valid: false };
      }
      const data = (await res.json()) as { sessionId?: unknown; token?: unknown };
      if (
        typeof data.sessionId !== 'string'
        || !data.sessionId.startsWith('hsess-')
        || data.sessionId === previousSessionId
        || typeof data.token !== 'string'
        || data.token.length === 0
      ) {
        return { valid: false };
      }
      if (this.sessionId !== previousSessionId) {
        return { valid: false, revoked: true };
      }
      this.sessionId = data.sessionId;
      this.sessionToken = data.token;
      completed = true;
      this.onSessionRotated?.({
        previousSessionId,
        sessionId: data.sessionId,
        token: data.token,
        rotationId,
      });
      return { valid: true, sessionId: data.sessionId };
    } catch {
      return { valid: false };
    } finally {
      if (!completed) {
        this.onSessionRotationState?.({ state: 'failed', rotationId });
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async submitTrackChange<T = Record<string, unknown>>(input: {
    readonly taskId: string;
    readonly url: string;
    readonly executorProfileId: string;
    readonly clientMsgId: string;
    readonly signal?: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly change: T }
    | { readonly ok: false; readonly statusCode?: number; readonly message?: string }
  > {
    if (!this.baseUrl || !this.sessionToken) {
      return { ok: false, message: '桌面端尚未建立可信 Daemon 会话' };
    }
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/assistant/changes`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          taskId: input.taskId,
          url: input.url,
          executorProfileId: input.executorProfileId,
          clientMsgId: input.clientMsgId,
        }),
        signal: input.signal,
      });
      if (res.ok) {
        const change = (await res.json()) as T;
        return { ok: true, change };
      }
      return {
        ok: false,
        statusCode: res.status,
        message: '未能确认追踪，请核对 PR 地址、项目策略与授权后重试',
      };
    } catch {
      return { ok: false, message: '追踪请求异常中断，请刷新核对' };
    }
  }

  async submitChangeApproval<T = Record<string, unknown>>(input: {
    readonly changeId: string;
    readonly expectedRevision: number;
    readonly expectedHeadSha: string;
    readonly clientMsgId: string;
    readonly action: 'approve_only' | 'approve_and_merge';
    readonly expectedMergeIdentityMode: 'human' | 'agent_profile';
    readonly expectedMergePolicyRevision: number;
    readonly signal?: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly change: T }
    | { readonly ok: false; readonly definitiveNonWrite: boolean; readonly statusCode?: number; readonly message?: string }
  > {
    if (!this.baseUrl || !this.sessionToken) {
      return { ok: false, definitiveNonWrite: true, message: '桌面端尚未建立可信 Daemon 会话' };
    }
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/api/assistant/changes/${encodeURIComponent(input.changeId)}/approve`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.sessionToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            expectedRevision: input.expectedRevision,
            expectedHeadSha: input.expectedHeadSha,
            clientMsgId: input.clientMsgId,
            action: input.action,
            expectedMergeIdentityMode: input.expectedMergeIdentityMode,
            expectedMergePolicyRevision: input.expectedMergePolicyRevision,
          }),
          signal: input.signal,
        },
      );
      if (res.ok) {
        const change = (await res.json()) as T;
        return { ok: true, change };
      }
      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 409) {
        return {
          ok: false,
          definitiveNonWrite: true,
          statusCode: res.status,
          message: '本次审批未获准，请刷新核对授权和版本后重试',
        };
      }
      return {
        ok: false,
        definitiveNonWrite: false,
        statusCode: res.status,
      };
    } catch {
      return { ok: false, definitiveNonWrite: false };
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      const proc = this.child;
      const prevSessionId = this.sessionId;
      this.child = null;
      this.sessionToken = undefined;
      this.sessionId = undefined;
      if (prevSessionId) {
        this.onSessionInvalidated?.(prevSessionId);
      }
      if (this.managed && proc) {
        await terminateProcessTree(proc, {
          platform: this.config.platform,
          detached: this.detached,
        });
      }
      this.managed = false;
    })();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }
}
