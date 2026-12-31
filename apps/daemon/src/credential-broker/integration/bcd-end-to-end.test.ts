import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import type { Project, Task } from '@quest/protocol';
import { resolveTaskGitCommitIdentityAsync } from '../../runtime/commit-identity.js';
import type { AgentRuntime, AgentRuntimeStartOptions, LiveAgentHandle } from '../../runtime/types.js';
import { QuestStore } from '../../store.js';
import type { ChangeAccess, ChangeProvider } from '../../change-flow/contracts.js';
import { startTestDaemonServer } from '../../test-helpers.js';
import type { GitHubHttpClient } from '../github-apps/types.js';
import { createDesktopGitHubBotServiceAdapter } from '../host/bot-desktop-client.js';
import { startIsolatedGitHubBotHost } from '../host/bot-host.js';
import { startIsolatedBrokerHost } from '../host/broker-host.js';
import { createDesktopGitHubAuthServiceAdapter } from '../host/desktop-client.js';
import {
  buildLinuxBrokerHostRuntime,
  createBotIsolationGate,
  parseLinuxBrokerHostCliArgs,
} from '../host/linux-deploy-runtime.js';
import { createLinuxHumanVerificationProvider } from '../host/linux-human-verification.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from '../host/linux-peercred.js';
import {
  createLinuxDesktopSessionAttestor,
  type ProcFileReader,
} from '../host/linux-session-attestation.js';
import { createLinuxUnixSocketHostAdapter } from '../host/platform-adapters.js';
import { createCrossProcessBotIdentitySource } from './bot-identity-bridge.js';

function makeTemp0700Dir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function generateTestPem(dir: string, name: string): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const filePath = path.join(dir, name);
  writeFileSync(filePath, pem, { mode: 0o600 });
  return filePath;
}

function makeSyntheticProcReader(
  helperBinaryPath: string,
  clientUid: number,
  parentExe = '/usr/lib/quest/quest-desktop',
): ProcFileReader {
  return {
    readFile(filePath: string): string | undefined {
      if (filePath === '/proc/2000/stat') {
        return '2000 (quest-desktop) S 1 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 444333 0 0';
      }
      if (filePath === '/proc/2000/status') {
        return `PPid:\t1\nTracerPid:\t0\nUid:\t${clientUid}\t${clientUid}\t${clientUid}\t${clientUid}\n`;
      }
      if (filePath.endsWith('/stat')) {
        return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777888 0 0';
      }
      if (filePath.endsWith('/status')) {
        return `PPid:\t2000\nTracerPid:\t0\nUid:\t${clientUid}\t${clientUid}\t${clientUid}\t${clientUid}\n`;
      }
      if (filePath.endsWith('/cgroup')) {
        return '0::/user.slice/user-1000.slice/session-2.scope\n';
      }
      if (filePath.endsWith('/loginuid')) {
        return `${clientUid}\n`;
      }
      return undefined;
    },
    readLink(filePath: string): string | undefined {
      if (filePath === '/proc/2000/exe') return parentExe;
      if (filePath.endsWith('/exe')) return helperBinaryPath;
      return undefined;
    },
  };
}

function createFakeBotGitHubHttp(options?: {
  onInstallationsLookup?: () => Promise<void> | void;
}): GitHubHttpClient {
  return async (req) => {
    const authHeader = req.headers.Authorization ?? req.headers.authorization ?? '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '');
    const payloadSegment = jwt.split('.')[1] ?? '';
    let iss = '';
    try {
      iss = payloadSegment
        ? String(JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')).iss ?? '')
        : '';
    } catch {
      iss = '';
    }
    const isMingjian = iss === '5002' || iss === 'Iv1.mingjian5002' || req.url.includes('/8002/') || req.url.includes('quest-mingjian');

    if (req.url === 'https://api.github.com/app' && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () =>
          isMingjian
            ? {
              id: 5002,
              node_id: 'APP_NODE_MINGJIAN',
              client_id: 'Iv1.mingjian5002',
              slug: 'quest-mingjian',
              name: 'Quest Mingjian',
              owner: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
              permissions: { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' },
            }
            : {
              id: 5001,
              node_id: 'APP_NODE_GONGSHU',
              client_id: 'Iv1.gongshu5001',
              slug: 'quest-gongshu',
              name: 'Quest Gongshu',
              owner: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
              permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
            },
      };
    }
    if (req.url === 'https://api.github.com/repos/acme/quest/installation' && req.method === 'GET') {
      await options?.onInstallationsLookup?.();
      return {
        status: 200,
        redirected: false,
        json: async () =>
          isMingjian
            ? {
              id: 8002,
              app_id: 5002,
              app_slug: 'quest-mingjian',
              account: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
              repository_selection: 'selected',
              permissions: { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' },
              suspended_at: null,
            }
            : {
              id: 8001,
              app_id: 5001,
              app_slug: 'quest-gongshu',
              account: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
              repository_selection: 'selected',
              permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
              suspended_at: null,
            },
      };
    }
    if (req.url.startsWith('https://api.github.com/app/installations') && req.method === 'GET') {
      await options?.onInstallationsLookup?.();
      const single = isMingjian
        ? {
          id: 8002,
          app_id: 5002,
          app_slug: 'quest-mingjian',
          account: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
          repository_selection: 'selected',
          permissions: { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' },
          suspended_at: null,
        }
        : {
          id: 8001,
          app_id: 5001,
          app_slug: 'quest-gongshu',
          account: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
          repository_selection: 'selected',
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
          suspended_at: null,
        };
      if (/\/app\/installations\/\d+$/.test(req.url)) {
        return { status: 200, redirected: false, json: async () => single };
      }
      return { status: 200, redirected: false, json: async () => [single] };
    }
    if (req.url.includes('/access_tokens') && req.method === 'POST') {
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: `synthetic_inst_${isMingjian ? 'mingjian' : 'gongshu'}_${randomBytes(6).toString('hex')}`,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          permissions: isMingjian
            ? { contents: 'read', pull_requests: 'read', checks: 'write', metadata: 'read' }
            : { contents: 'write', pull_requests: 'write', metadata: 'read' },
          repository_selection: 'selected',
          repositories: [
            {
              id: 901,
              node_id: 'R_ACME_QUEST',
              full_name: 'acme/quest',
              owner: { id: 7001, login: 'acme', node_id: 'ORG_ACME', type: 'Organization' },
            },
          ],
        }),
      };
    }
    if (req.url.startsWith('https://api.github.com/users/') && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () =>
          isMingjian
            ? { id: 420002, node_id: 'BOT_NODE_MINGJIAN', login: 'quest-mingjian[bot]', type: 'Bot' }
            : { id: 420001, node_id: 'BOT_NODE_GONGSHU', login: 'quest-gongshu[bot]', type: 'Bot' },
      };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not_found' }) };
  };
}

test('B+C+D-1: desktop-client -> Unix socket -> Track D host covers locked interactive hint, passive no-popup, cancel/retry, and safe connect reauth (same-human ok, wrong-human rejected)', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED test');
    return;
  }
  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`C compiler unavailable: ${compiled.reason}`);
    return;
  }

  const sandboxDir = makeTemp0700Dir('quest-bcd-human-');
  const secretDir = makeTemp0700Dir('quest-bcd-secret-');
  const socketPath = path.join(sandboxDir, 'human-broker.sock');
  const masterKeyFile = path.join(sandboxDir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const syntheticBrokerUid = typeof process.getuid === 'function' ? process.getuid() : 998;
  const syntheticClientUid = syntheticBrokerUid + 1;

  let nowMs = 1_700_000_000_000;
  let polkitPassiveCalls = 0;
  let polkitInteractiveCalls = 0;
  let nextGitHubHuman: { id: number; login: string } = { id: 1001, login: 'synth-human' };
  let deviceSeq = 0;
  let allowPollComplete = false;
  const promptFrames: string[] = [];

  const cliConfig = parseLinuxBrokerHostCliArgs([
    '--socket', socketPath,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(syntheticBrokerUid),
    '--trusted-client-uid', String(syntheticClientUid),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', secretDir,
    '--master-key-file', masterKeyFile,
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--prompt-helper-bin', '/usr/lib/quest/prompt-helper',
    '--app-client-id', 'Iv1.bcd-human-test',
    '--enable-github-transport',
    '--agents-separate-uid',
    '--routine-cache-ttl-ms', '300000',
    '--auto-poll-interval-ms', '20',
  ]);

  const runtime = buildLinuxBrokerHostRuntime(cliConfig, {
    clock: () => nowMs,
    procReader: makeSyntheticProcReader(compiled.binaryPath, syntheticClientUid),
    commandRunner: async (binary, args) => {
      if (binary === '/usr/bin/loginctl') {
        return {
          exitCode: 0,
          stdout: [
            'Id=2',
            `User=${syntheticClientUid}`,
            'Name=alice',
            'State=active',
            'Type=wayland',
            'Class=user',
            'Remote=no',
            'Active=yes',
            'LockedHint=no',
            'Seat=seat0',
          ].join('\n'),
          stderr: '',
        };
      }
      if (binary === '/usr/bin/pkcheck') {
        const interactive = args.includes('--allow-user-interaction');
        if (!interactive) {
          polkitPassiveCalls += 1;
          return { exitCode: 2, stdout: '', stderr: 'authorization_required' };
        }
        polkitInteractiveCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 127, stdout: '', stderr: 'unknown_bin' };
    },
    deliverPromptFrame: async (frameJson) => {
      promptFrames.push(frameJson);
    },
    fetchImpl: async (url) => {
      if (url === 'https://github.com/login/device/code') {
        deviceSeq += 1;
        return {
          status: 200,
          redirected: false,
          text: async () => JSON.stringify({
            device_code: `synthetic-dev-${deviceSeq}`,
            user_code: `ABCD-100${deviceSeq}`,
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 1,
          }),
        };
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        if (!allowPollComplete) {
          return {
            status: 200,
            redirected: false,
            text: async () => JSON.stringify({ error: 'authorization_pending' }),
          };
        }
        return {
          status: 200,
          redirected: false,
          text: async () => JSON.stringify({
            access_token: `synthetic-token-${deviceSeq}-${nextGitHubHuman.id}`,
            token_type: 'bearer',
            scope: '',
          }),
        };
      }
      if (url === 'https://api.github.com/user') {
        return {
          status: 200,
          redirected: false,
          text: async () => JSON.stringify({
            id: nextGitHubHuman.id,
            node_id: `U_NODE_${nextGitHubHuman.id}`,
            login: nextGitHubHuman.login,
            type: 'User',
          }),
        };
      }
      return { status: 404, redirected: false, text: async () => '{}' };
    },
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o40700,
      uid: syntheticBrokerUid,
    }),
    evaluatePeerPolicy: () => ({
      allowed: true,
      reason: 'ok',
      humanVerified: true,
    }),
  });

  // Override selfCred/peerCred UID check for same-UID unprivileged test sandbox via adapter
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const distinctBrokerUid = currentUid + 500;
  const baseAttestor = createLinuxDesktopSessionAttestor({
    trustedClientExePaths: [compiled.binaryPath],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    loginctlPath: '/usr/bin/loginctl',
    agentsRunUnderSeparateUid: true,
    procReader: makeSyntheticProcReader(compiled.binaryPath, currentUid),
    commandRunner: async (binary) =>
      binary === '/usr/bin/loginctl'
        ? {
          exitCode: 0,
          stdout: [
            'Id=2',
            `User=${currentUid}`,
            'Name=alice',
            'State=active',
            'Type=wayland',
            'Class=user',
            'Remote=no',
            'Active=yes',
            'LockedHint=no',
            'Seat=seat0',
          ].join('\n'),
          stderr: '',
        }
        : { exitCode: 127, stdout: '', stderr: '' },
  });

  let simulateSameUidPeer = true;
  const host = await startIsolatedBrokerHost({
    ...runtime.options,
    autoPollIntervalMs: 15,
    expectedBrokerUid: distinctBrokerUid,
    trustedClientUids: [currentUid],
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o40700,
      uid: distinctBrokerUid,
    }),
    evaluatePeerPolicy: () =>
      simulateSameUidPeer
        ? { allowed: false, reason: 'isolation_unverified', humanVerified: false }
        : { allowed: true, reason: 'ok', humanVerified: true },
    sessionAttestor: {
      attestPeer: (input) =>
        baseAttestor.attestPeer({
          ...input,
          selfCred: {
            ...input.selfCred,
            uid: simulateSameUidPeer ? input.peerCred.uid : distinctBrokerUid,
          },
          peerCred: {
            ...input.peerCred,
            exe: compiled.binaryPath,
          },
        }),
      verifySubjectLive: (input) => baseAttestor.verifySubjectLive(input),
    },
  });

  const statusCtx = (activeRequestId?: string) => ({
    platform: 'linux',
    ...(activeRequestId ? { activeRequestId } : {}),
    signal: new AbortController().signal,
  });

  // Also verify default fail-closed adapter without socket
  const defaultDesktopClient = createDesktopGitHubAuthServiceAdapter({ platform: 'linux' });
  assert.deepEqual(await defaultDesktopClient.getStatus(statusCtx()), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'service_missing',
    repositories: [],
  });

  const desktopClient = createDesktopGitHubAuthServiceAdapter({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      expectServerUid: currentUid,
      forbidSameUid: false,
    }),
  });

  try {
    // 1. Same-UID peer is rejected fail-closed with zero interactive Polkit popups and no capability flag
    const sameUidStatus = await desktopClient.getStatus(statusCtx());
    assert.equal(sameUidStatus.state, 'unavailable');
    assert.equal(sameUidStatus.reason, 'isolation_unverified');
    assert.equal('interactiveHumanVerificationAvailable' in sameUidStatus, false);
    assert.equal(polkitInteractiveCalls, 0);

    // 2. Trusted distinct-UID broker: passive getStatus returns locked/human_verification_required + interactiveHumanVerificationAvailable: true, ZERO interactive popups
    simulateSameUidPeer = false;
    const lockedStatus = await desktopClient.getStatus(statusCtx());
    assert.deepEqual(lockedStatus, {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
      interactiveHumanVerificationAvailable: true,
    });
    assert.equal(polkitPassiveCalls, 1);
    assert.equal(polkitInteractiveCalls, 0);

    // 3. Connect triggers interactive Polkit auth -> opened -> cancel -> retry completes binding
    const req1 = 'req-bcd-connect-1';
    assert.deepEqual(
      await desktopClient.requestAuthorization('connect', {
        platform: 'linux',
        requestId: req1,
        sessionId: 'unused-client-side',
        signal: new AbortController().signal,
      }),
      { status: 'opened' },
    );
    assert.equal(polkitInteractiveCalls, 1);
    assert.equal(promptFrames.length, 1);

    await desktopClient.cancelActiveFlow?.({
      requestId: req1,
      sessionId: 'unused-client-side',
      reason: 'user_cancelled',
    });

    // Retry connect and allow poll to complete for synth-human (id 1001)
    allowPollComplete = true;
    const req2 = 'req-bcd-connect-2';
    assert.deepEqual(
      await desktopClient.requestAuthorization('connect', {
        platform: 'linux',
        requestId: req2,
        sessionId: 'unused-client-side',
        signal: new AbortController().signal,
      }),
      { status: 'opened' },
    );
    for (let i = 0; i < 40; i += 1) {
      nowMs += 1500;
      const s = await desktopClient.getStatus(statusCtx(req2));
      if (s.state === 'ready' && s.account === 'synth-human') break;
      await delay(25);
    }
    const boundStatus = await desktopClient.getStatus(statusCtx(req2));
    assert.equal(boundStatus.state, 'ready', JSON.stringify(boundStatus));
    assert.equal(boundStatus.account, 'synth-human', JSON.stringify(boundStatus));

    // 4. Advance clock past routine cache TTL (300s) -> locked + interactiveHumanVerificationAvailable: true
    nowMs += 305_000;
    const relocked = await desktopClient.getStatus(statusCtx());
    assert.equal(relocked.state, 'locked');
    assert.equal(relocked.interactiveHumanVerificationAvailable, true);

    // 5. Existing binding `connect` with WRONG human (id 9999) is rejected and preserves synth-human!
    nextGitHubHuman = { id: 9999, login: 'other-human' };
    const reqWrong = 'req-bcd-wrong-human';
    assert.deepEqual(
      await desktopClient.requestAuthorization('connect', {
        platform: 'linux',
        requestId: reqWrong,
        sessionId: 'unused-client-side',
        signal: new AbortController().signal,
      }),
      { status: 'opened' },
    );
    for (let i = 0; i < 40; i += 1) {
      nowMs += 1500;
      const s = await desktopClient.getStatus(statusCtx(reqWrong));
      if (s.activeFlowState === 'failed') break;
      await delay(25);
    }
    const afterWrong = await desktopClient.getStatus(statusCtx());
    assert.equal(afterWrong.state, 'ready');
    assert.equal(afterWrong.account, 'synth-human');

    // 6. Existing binding `connect` with SAME human (id 1001) replaces cleanly!
    nowMs += 305_000;
    nextGitHubHuman = { id: 1001, login: 'synth-human' };
    const reqSame = 'req-bcd-same-human';
    assert.deepEqual(
      await desktopClient.requestAuthorization('connect', {
        platform: 'linux',
        requestId: reqSame,
        sessionId: 'unused-client-side',
        signal: new AbortController().signal,
      }),
      { status: 'opened' },
    );
    for (let i = 0; i < 40; i += 1) {
      nowMs += 1500;
      const s = await desktopClient.getStatus(statusCtx(reqSame));
      if (s.activeFlowState === 'completed') break;
      await delay(25);
    }
    const afterSame = await desktopClient.getStatus(statusCtx());
    assert.equal(afterSame.state, 'ready');
    assert.equal(afterSame.account, 'synth-human');
  } finally {
    await host.close();
    rmSync(sandboxDir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
    cleanupCachedLinuxPeerCredHelper();
  }
});

test('B+C+D-2: Bot host wired to real Track-D createBotIsolationGate enforces per-operation high-risk Polkit verification and blocks write on session invalidation', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED test');
    return;
  }
  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`C compiler unavailable: ${compiled.reason}`);
    return;
  }

  const sandboxDir = makeTemp0700Dir('quest-bcd-bot-gate-');
  const secretDir = makeTemp0700Dir('quest-bcd-bot-secret-');
  const socketPath = path.join(sandboxDir, 'bot-broker.sock');
  const pem1 = generateTestPem(sandboxDir, 'gongshu-1.pem');
  const pem2 = generateTestPem(sandboxDir, 'gongshu-2.pem');

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const syntheticBrokerUid = currentUid + 500; // distinct from currentUid to simulate separate broker account

  let passivePkcheckCalls = 0;
  let highRiskPkcheckCalls = 0;
  let routinePkcheckAllow = false;
  let sessionLocked = false;
  let desktopProcessAlive = true;
  let activeDesktopSession = '2';
  let secretDirMode = 0o40700;
  let onLookupAction: (() => void) | undefined;
  let onHighRiskVerifyAction: (() => void) | undefined;
  let capturedSessionId: string | undefined;

  const baseProc = makeSyntheticProcReader(compiled.binaryPath, currentUid);
  const dynamicProcReader: ProcFileReader = {
    readFile(filePath: string): string | undefined {
      if (!desktopProcessAlive && filePath.startsWith('/proc/2000/')) {
        return undefined;
      }
      if (filePath.endsWith('/cgroup')) {
        return `0::/user.slice/user-1000.slice/session-${activeDesktopSession}.scope\n`;
      }
      return baseProc.readFile(filePath);
    },
    readLink(filePath: string): string | undefined {
      if (!desktopProcessAlive && filePath.startsWith('/proc/2000/')) {
        return undefined;
      }
      return baseProc.readLink(filePath);
    },
  };

  const sessionAttestor = createLinuxDesktopSessionAttestor({
    trustedClientExePaths: [compiled.binaryPath],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    loginctlPath: '/usr/bin/loginctl',
    agentsRunUnderSeparateUid: true,
    procReader: dynamicProcReader,
    commandRunner: async (binary) => {
      if (binary === '/usr/bin/loginctl') {
        return {
          exitCode: 0,
          stdout: [
            `Id=${activeDesktopSession}`,
            `User=${currentUid}`,
            'Name=alice',
            'State=active',
            'Type=wayland',
            'Class=user',
            'Remote=no',
            'Active=yes',
            `LockedHint=${sessionLocked ? 'yes' : 'no'}`,
            'Seat=seat0',
          ].join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 127, stdout: '', stderr: '' };
    },
  });

  const humanVerificationProvider = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    commandRunner: async (_bin, args) => {
      const actionIdx = args.indexOf('--action-id');
      const actionId = actionIdx >= 0 ? args[actionIdx + 1] : '';
      const interactive = args.includes('--allow-user-interaction');
      if (!interactive) {
        passivePkcheckCalls += 1;
        return routinePkcheckAllow
          ? { exitCode: 0, stdout: '', stderr: '' }
          : { exitCode: 2, stdout: '', stderr: 'authorization_required' };
      }
      if (actionId.includes('high-risk')) {
        if (onHighRiskVerifyAction) {
          const fn = onHighRiskVerifyAction;
          onHighRiskVerifyAction = undefined;
          fn();
        }
        highRiskPkcheckCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'denied' };
    },
  });

  const baseGate = createBotIsolationGate({
    expectedBrokerUid: syntheticBrokerUid,
    trustedClientUids: [currentUid],
    trustedClientExePaths: [compiled.binaryPath],
    secretStoreDir: secretDir,
    sessionAttestor,
    humanVerificationProvider,
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: secretDirMode,
      uid: syntheticBrokerUid,
    }),
  });

  // Adapt selfCred.uid to syntheticBrokerUid in unprivileged test process (kernel SO_PEERCRED still validates real peer PID/UID)
  const isolationGate = {
    async verifyPeerForBotOperation(req: Parameters<typeof baseGate.verifyPeerForBotOperation>[0]) {
      const decision = await baseGate.verifyPeerForBotOperation({
        ...req,
        selfCred: { ...req.selfCred, uid: syntheticBrokerUid },
        peerCred: { ...req.peerCred, exe: compiled.binaryPath },
      });
      if (decision.attestation.session?.sessionId) {
        capturedSessionId = decision.attestation.session.sessionId;
      }
      return decision;
    },
    reverifyLiveSubjectForBotWrite(
      req: Parameters<NonNullable<typeof baseGate.reverifyLiveSubjectForBotWrite>>[0],
    ) {
      return baseGate.reverifyLiveSubjectForBotWrite!({
        ...req,
        selfCred: { ...req.selfCred, uid: syntheticBrokerUid },
        peerCred: { ...req.peerCred, exe: compiled.binaryPath },
      });
    },
    invalidateSession(sessionId: string) {
      baseGate.invalidateSession(sessionId);
    },
  };

  let botHost: Awaited<ReturnType<typeof startIsolatedGitHubBotHost>>;
  botHost = await startIsolatedGitHubBotHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    http: createFakeBotGitHubHttp({
      onInstallationsLookup: () => {
        onLookupAction?.();
      },
    }),
    isolationGate,
  });

  const botClient = createDesktopGitHubBotServiceAdapter({
    platform: 'linux',
    linux: {
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      expectServerUid: currentUid,
      forbidSameUid: false,
    },
  });

  try {
    // 1. Passive getStatus never triggers interactive Polkit popup; returns locked when routine not granted
    const lockedStatus = await botClient.getStatus({ platform: 'linux' });
    assert.equal(lockedStatus.state, 'locked');
    assert.equal(lockedStatus.reason, 'human_verification_required');
    assert.equal(passivePkcheckCalls, 1);
    assert.equal(highRiskPkcheckCalls, 0);

    // 2. B1-import: Desktop process exits mid-flight during import_bind -> blocked with ZERO writes (1 Polkit prompt only)
    onLookupAction = () => {
      desktopProcessAlive = false;
    };
    const deadDesktopImport = await botClient.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 5001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pem1,
      },
      { platform: 'linux' },
    );
    onLookupAction = undefined;
    desktopProcessAlive = true;
    assert.equal(deadDesktopImport.status, 'locked');
    assert.equal(highRiskPkcheckCalls, 1);
    assert.equal(botHost.getBindingRefForProfile('gongshu'), undefined);

    // 3. Normal high-risk import_bind triggers fresh high-risk Polkit verification ONCE
    const imported = await botClient.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 5001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pem1,
      },
      { platform: 'linux' },
    );
    assert.equal(imported.status, 'bound', JSON.stringify(imported));
    assert.equal(highRiskPkcheckCalls, 2);

    // 4. Normal high-risk rotate_key triggers fresh high-risk verification ONCE (never reuses cache)
    const rotated = await botClient.rotateKey(
      {
        bindingId: imported.binding.bindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem2,
      },
      { platform: 'linux' },
    );
    assert.equal(rotated.status, 'rotated');
    assert.equal(highRiskPkcheckCalls, 3);

    // 5. B1-lock: Screen locks (LockedHint=yes) mid-flight during rotate_key -> blocked with ZERO writes & preserves v2!
    onLookupAction = () => {
      sessionLocked = true;
    };
    const lockedRotate = await botClient.rotateKey(
      {
        bindingId: rotated.binding.bindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem1,
      },
      { platform: 'linux' },
    );
    onLookupAction = undefined;
    sessionLocked = false;
    assert.equal(lockedRotate.status, 'locked');
    assert.equal(highRiskPkcheckCalls, 4);
    assert.equal(botHost.getBindingRefForProfile('gongshu')?.version, 2);

    // 6. B1-isolation: Secret dir permissions degrade mid-flight during rotate_key -> unavailable with ZERO writes & preserves v2!
    onLookupAction = () => {
      secretDirMode = 0o40777;
    };
    const brokenIsoRotate = await botClient.rotateKey(
      {
        bindingId: rotated.binding.bindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem1,
      },
      { platform: 'linux' },
    );
    onLookupAction = undefined;
    secretDirMode = 0o40700;
    assert.equal(brokenIsoRotate.status, 'unavailable');
    assert.equal(highRiskPkcheckCalls, 5);
    assert.equal(botHost.getBindingRefForProfile('gongshu')?.version, 2);

    // 7. B1-target-snapshot: Target binding/version is snapshotted BEFORE awaiting Polkit;
    // if target is unbound while awaiting Polkit, op1 MUST fail with BINDING_NOT_ACTIVE (0 writes)
    onHighRiskVerifyAction = () => {
      botHost.appsService.unbindBinding(rotated.binding.bindingId);
    };
    const mutatedDuringPolkit = await botClient.rotateKey(
      {
        bindingId: rotated.binding.bindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem1,
      },
      { platform: 'linux' },
    );
    assert.equal(mutatedDuringPolkit.status, 'rejected');
    assert.equal(mutatedDuringPolkit.code, 'BINDING_NOT_ACTIVE');
    assert.equal(highRiskPkcheckCalls, 6);
    assert.equal(botHost.getBindingRefForProfile('gongshu'), undefined);

    // Re-import clean binding so step 8 can verify explicit session revocation on unbind
    const rebound = await botClient.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 5001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pem1,
      },
      { platform: 'linux' },
    );
    assert.equal(rebound.status, 'bound');
    assert.equal(highRiskPkcheckCalls, 7);

    // 8. Gate-backed cross-process projection: readable before revoke, rejected after revoke (both methods + blocked_no_fallback), and other valid session still works!
    routinePkcheckAllow = true;
    const gateProjectionSource = createCrossProcessBotIdentitySource({
      platform: 'linux',
      linux: {
        socketPath,
        helperBinaryPath: compiled.binaryPath,
        expectServerUid: currentUid,
        forbidSameUid: false,
      },
    });
    const repoMeta = { isGitRepo: true, remoteUrl: 'https://github.com/acme/quest.git' };

    const beforeRevokeRef = await gateProjectionSource.getBindingRefForProfile?.('gongshu');
    const beforeRevokeIdent = await gateProjectionSource.getCommitIdentityForProfile?.('gongshu');
    assert.equal(beforeRevokeRef?.bindingId, rebound.binding.bindingId);
    assert.equal(beforeRevokeIdent?.name, 'quest-gongshu[bot]');
    const beforeRevokeResolved = await resolveTaskGitCommitIdentityAsync({
      profileId: 'gongshu',
      project: repoMeta,
      actualRepo: repoMeta,
      trustedBotIdentitySource: gateProjectionSource,
    });
    assert.equal(beforeRevokeResolved.mode, 'trusted_bot');

    // Explicit session revocation blocks unbind, routine getStatus, AND both gate-backed projection reads!
    assert.ok(capturedSessionId);
    botHost.revokeSession(capturedSessionId);
    const revokedUnbind = await botClient.unbind(
      { bindingId: rebound.binding.bindingId, profileId: 'gongshu' },
      { platform: 'linux' },
    );
    assert.equal(revokedUnbind.status, 'locked');
    assert.equal(botHost.getBindingRefForProfile('gongshu')?.bindingId, rebound.binding.bindingId);

    const postRevokeStatus = await botClient.getStatus({ platform: 'linux' });
    assert.equal(postRevokeStatus.state, 'locked');
    assert.equal(postRevokeStatus.reason, 'human_verification_required');

    assert.equal(await gateProjectionSource.getBindingRefForProfile?.('gongshu'), undefined);
    assert.equal(await gateProjectionSource.getCommitIdentityForProfile?.('gongshu'), undefined);
    const afterRevokeResolved = await resolveTaskGitCommitIdentityAsync({
      profileId: 'gongshu',
      project: repoMeta,
      actualRepo: repoMeta,
      trustedBotIdentitySource: gateProjectionSource,
    });
    assert.equal(afterRevokeResolved.mode, 'blocked_no_fallback');

    // Another valid live desktop session (session-3) can still read the projection cleanly!
    activeDesktopSession = '3';
    const otherSessionRef = await gateProjectionSource.getBindingRefForProfile?.('gongshu');
    const otherSessionIdent = await gateProjectionSource.getCommitIdentityForProfile?.('gongshu');
    assert.equal(otherSessionRef?.bindingId, rebound.binding.bindingId);
    assert.equal(otherSessionIdent?.name, 'quest-gongshu[bot]');
    const otherSessionResolved = await resolveTaskGitCommitIdentityAsync({
      profileId: 'gongshu',
      project: repoMeta,
      actualRepo: repoMeta,
      trustedBotIdentitySource: gateProjectionSource,
    });
    assert.equal(otherSessionResolved.mode, 'trusted_bot');
  } finally {
    await botHost.close();
    rmSync(sandboxDir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
    cleanupCachedLinuxPeerCredHelper();
  }
});

test('B+C+D-3: test-hosted Unix socket SO_PEERCRED createCrossProcessBotIdentitySource drives real Git commit author and fail-closed unbind (zero in-process host passed to Daemon)', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED test');
    return;
  }
  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`C compiler unavailable: ${compiled.reason}`);
    return;
  }

  const sandboxDir = makeTemp0700Dir('quest-bcd-crossproc-');
  const secretDir = makeTemp0700Dir('quest-bcd-crossproc-secret-');
  const repoDir = makeTemp0700Dir('quest-bcd-gitrepo-');
  const socketPath = path.join(sandboxDir, 'bot-crossproc.sock');
  const gongshuPem = generateTestPem(sandboxDir, 'gongshu.pem');
  const mingjianPem = generateTestPem(sandboxDir, 'mingjian.pem');

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const syntheticBrokerUid = currentUid + 500;
  let highRiskCalls = 0;

  // Initialize a real temporary Git repository with personal fallback config (must NOT be used!)
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Personal Fallback'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'personal@example.test'], { cwd: repoDir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/quest.git'], { cwd: repoDir });
  writeFileSync(path.join(repoDir, 'README.md'), '# Quest B+C+D Test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });

  const sessionAttestor = createLinuxDesktopSessionAttestor({
    trustedClientExePaths: [compiled.binaryPath],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    loginctlPath: '/usr/bin/loginctl',
    agentsRunUnderSeparateUid: true,
    procReader: makeSyntheticProcReader(compiled.binaryPath, currentUid),
    commandRunner: async (binary) =>
      binary === '/usr/bin/loginctl'
        ? {
          exitCode: 0,
          stdout: [
            'Id=2',
            `User=${currentUid}`,
            'Name=alice',
            'State=active',
            'Type=wayland',
            'Class=user',
            'Remote=no',
            'Active=yes',
            'LockedHint=no',
            'Seat=seat0',
          ].join('\n'),
          stderr: '',
        }
        : { exitCode: 127, stdout: '', stderr: '' },
  });

  const humanVerificationProvider = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    commandRunner: async (_bin, args) => {
      if (args.includes('--allow-user-interaction')) {
        highRiskCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 2, stdout: '', stderr: 'authorization_required' };
    },
  });

  const baseGate = createBotIsolationGate({
    expectedBrokerUid: syntheticBrokerUid,
    trustedClientUids: [currentUid],
    trustedClientExePaths: [compiled.binaryPath],
    secretStoreDir: secretDir,
    sessionAttestor,
    humanVerificationProvider,
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o40700,
      uid: syntheticBrokerUid,
    }),
  });

  const botHost = await startIsolatedGitHubBotHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    http: createFakeBotGitHubHttp(),
    isolationGate: {
      verifyPeerForBotOperation: (req) =>
        baseGate.verifyPeerForBotOperation({
          ...req,
          selfCred: { ...req.selfCred, uid: syntheticBrokerUid },
          peerCred: { ...req.peerCred, exe: compiled.binaryPath },
        }),
      reverifyLiveSubjectForBotWrite: (req) =>
        baseGate.reverifyLiveSubjectForBotWrite!({
          ...req,
          selfCred: { ...req.selfCred, uid: syntheticBrokerUid },
          peerCred: { ...req.peerCred, exe: compiled.binaryPath },
        }),
      invalidateSession: (id) => baseGate.invalidateSession(id),
    },
    evaluateProjectionPeer: ({ peerCred }) =>
      peerCred.uid === currentUid
        ? { allowed: true, reason: 'ok', humanVerified: false }
        : { allowed: false, reason: 'peer_untrusted', humanVerified: false },
  });

  const botClient = createDesktopGitHubBotServiceAdapter({
    platform: 'linux',
    linux: {
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      expectServerUid: currentUid,
      forbidSameUid: false,
    },
  });

  // 1. Default cross-process identity source without socket MUST fail closed (blocked_no_fallback)
  const unconfiguredCrossProc = createCrossProcessBotIdentitySource({ platform: 'linux' });
  const unconfiguredResolved = await resolveTaskGitCommitIdentityAsync({
    profileId: 'gongshu',
    project: { isGitRepo: true, remoteUrl: 'https://github.com/acme/quest.git' },
    actualRepo: { isGitRepo: true, remoteUrl: 'https://github.com/acme/quest.git' },
    trustedBotIdentitySource: unconfiguredCrossProc,
  });
  assert.equal(unconfiguredResolved.mode, 'blocked_no_fallback');

  // 2. Real cross-process identity source over Unix socket (zero in-process host object!)
  const crossProcessIdentitySource = createCrossProcessBotIdentitySource({
    platform: 'linux',
    linux: {
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      expectServerUid: currentUid,
      forbidSameUid: false,
    },
  });

  const store = new QuestStore({ dbPath: ':memory:' });
  const recordedGitEnvs: Array<Record<string, string> | undefined> = [];
  let runtimeStarts = 0;

  const stubRuntime: AgentRuntime = {
    kind: 'codex',
    async start(
      _task: Task,
      _role,
      callbacks,
      _threadId,
      _modelConfig,
      _channelTools,
      options?: AgentRuntimeStartOptions,
    ): Promise<LiveAgentHandle> {
      runtimeStarts += 1;
      const gitEnv = options?.gitCommitIdentityEnv ? { ...options.gitCommitIdentityEnv } : undefined;
      recordedGitEnvs.push(gitEnv);
      let alive = true;
      callbacks.onStatus('idle', 'stub ready');
      return {
        isAlive: () => alive,
        async sendTurn() {
          callbacks.onStatus('working', 'executing', 'turn-1');
          callbacks.onStatus('idle', undefined, 'turn-1');
          return 'turn-1';
        },
        stop() {
          alive = false;
        },
      };
    },
  };

  let daemon: Awaited<ReturnType<typeof startTestDaemonServer>> | undefined;
  let client: QuestClient | undefined;
  try {
    daemon = await startTestDaemonServer({
      store,
      port: 0,
      runtimes: { codex: stubRuntime },
      trustedBotIdentitySource: crossProcessIdentitySource,
    });
    client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    await client.connect();
    const project = await client.bindProject({ rootPath: repoDir, name: 'quest' });
    const gongshuProfile = await client.createProfile({ name: '公输', runtimeKind: 'codex' });
    const gongshuProfileId = gongshuProfile.id;

    // 3. Import Gongshu (executor) & Mingjian (reviewer) via Desktop -> Unix socket -> Bot host + Track D gate
    const gongshuBound = await botClient.importAndBind(
      {
        profileId: gongshuProfileId,
        role: 'executor',
        appId: 5001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: gongshuPem,
      },
      { platform: 'linux' },
    );
    assert.equal(gongshuBound.status, 'bound', JSON.stringify(gongshuBound));

    const mingjianBound = await botClient.importAndBind(
      {
        profileId: 'mingjian',
        role: 'reviewer',
        appId: 5002,
        repositories: ['acme/quest'],
        hostSelectedPemPath: mingjianPem,
      },
      { platform: 'linux' },
    );
    assert.equal(mingjianBound.status, 'bound', JSON.stringify(mingjianBound));
    assert.equal(highRiskCalls, 2);

    // Verify cross-process projection exposes ONLY non-secret fields (no PEM/privateKey/token)
    const proj = await crossProcessIdentitySource.getBindingRefForProfile?.(gongshuProfileId);
    assert.ok(proj);
    assert.equal(proj.commitIdentity?.name, 'quest-gongshu[bot]');
    assert.equal(proj.commitIdentity?.email, '420001+quest-gongshu[bot]@users.noreply.github.com');
    assert.doesNotMatch(JSON.stringify(proj), /BEGIN RSA PRIVATE KEY|synthetic_inst_/);

    // 4. Create task in Daemon and send turn to Gongshu -> verify cross-process Bot Git env
    const task = await client.createTask({
      projectId: project.id,
      title: 'Verify B+C+D cross-process commit identity',
      description: 'Cross-process Unix socket projection test',
      members: [{ roleId: gongshuProfileId }],
    });

    await client.sendMessage(task.id, {
      targetRoleIds: [gongshuProfileId],
      content: `@${gongshuProfile.name} Commit with trusted Bot identity`,
    });
    for (let i = 0; i < 40 && runtimeStarts < 1; i += 1) {
      await delay(20);
    }
    assert.equal(runtimeStarts, 1);
    assert.deepEqual(recordedGitEnvs[0], {
      GIT_AUTHOR_NAME: 'quest-gongshu[bot]',
      GIT_AUTHOR_EMAIL: '420001+quest-gongshu[bot]@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'quest-gongshu[bot]',
      GIT_COMMITTER_EMAIL: '420001+quest-gongshu[bot]@users.noreply.github.com',
    });

    // Apply the exact Daemon-resolved env to a real commit in temp Git repo -> verify Bot author & untouched repo config
    writeFileSync(path.join(repoDir, 'feature.txt'), 'cross-process bot commit\n');
    execFileSync('git', ['add', 'feature.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'Bot authored commit'], {
      cwd: repoDir,
      env: { ...process.env, ...recordedGitEnvs[0] },
    });
    const gitIdent = execFileSync('git', ['log', '-1', '--format=%an|%ae|%cn|%ce'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    assert.equal(
      gitIdent,
      'quest-gongshu[bot]|420001+quest-gongshu[bot]@users.noreply.github.com|quest-gongshu[bot]|420001+quest-gongshu[bot]@users.noreply.github.com',
    );
    assert.equal(
      execFileSync('git', ['config', '--local', 'user.name'], { cwd: repoDir, encoding: 'utf8' }).trim(),
      'Personal Fallback',
    );

    // 5. Unbind Gongshu over Unix socket -> next Daemon turn re-queries cross-process & blocks with empty Git env!
    const unbound = await botClient.unbind(
      { bindingId: gongshuBound.binding.bindingId, profileId: gongshuProfileId },
      { platform: 'linux' },
    );
    assert.equal(unbound.status, 'unbound');
    assert.equal(highRiskCalls, 3);

    await client.sendMessage(task.id, {
      targetRoleIds: [gongshuProfileId],
      content: `@${gongshuProfile.name} Turn after unbind must not reuse Bot env`,
    });
    for (let i = 0; i < 40 && runtimeStarts < 2; i += 1) {
      await delay(20);
    }
    assert.equal(runtimeStarts, 2);
    assert.deepEqual(recordedGitEnvs[1], {
      GIT_AUTHOR_NAME: '',
      GIT_AUTHOR_EMAIL: '',
      GIT_COMMITTER_NAME: '',
      GIT_COMMITTER_EMAIL: '',
    });
  } finally {
    client?.disconnect();
    await daemon?.close();
    await botHost.close();
    rmSync(sandboxDir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    cleanupCachedLinuxPeerCredHelper();
  }
});

test('B+C+D-4: standalone ChangeFlow policy simulation (mock ChangeAccess/ChangeProvider) verifies independent review gate, approve_only, human vs bot policy routing, and revoked-session zero-write', async () => {
  const repoDir = makeTemp0700Dir('quest-bcd-policy-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Personal Fallback'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'personal@example.test'], { cwd: repoDir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/quest.git'], { cwd: repoDir });
  writeFileSync(path.join(repoDir, 'README.md'), '# Policy test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'Init'], { cwd: repoDir });

  const store = new QuestStore({ dbPath: ':memory:' });
  const headSha = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const mergeSha = 'c'.repeat(40);

  let sessionLive = true;
  let botBindingActive = true;
  const approveWrites: number[] = [];
  const mergeWrites: Array<{ number: number; actor: 'human' | 'bot'; executorProfileId?: string }> = [];
  const prState = new Map<
    number,
    {
      independentReview: 'passed' | 'failed' | 'unknown';
      approvedBy?: string;
      merged?: { by: string; at: number; sha: string; url: string };
    }
  >([
    [100, { independentReview: 'unknown' }],
    [101, { independentReview: 'passed' }],
    [102, { independentReview: 'passed' }],
    [103, { independentReview: 'passed' }],
  ]);

  // Narrow trusted ChangeAccess seam (zero PEMs, zero tokens, zero host objects exposed to Daemon)
  const changeAccess: ChangeAccess = {
    authorize(scope) {
      if (!sessionLive) return undefined;
      const mode = scope.mergeIdentityMode ?? 'agent_profile';
      if (mode === 'agent_profile' && !botBindingActive && scope.action === 'merge') {
        return undefined;
      }
      const provider: ChangeProvider = {
        async inspect(ref) {
          const st = prState.get(ref.number)!;
          return {
            ...ref,
            title: `PR #${ref.number}`,
            url: `https://github.com/acme/quest/pull/${ref.number}`,
            baseRef: 'main',
            baseSha,
            headSha,
            review: st.independentReview === 'passed' ? '明鉴独立审查通过' : '',
            impact: 'B+C+D 策略与门禁验证',
            checks: 'passed',
            independentReview: st.independentReview,
            approvedBy: st.approvedBy,
            mergeable: !st.merged,
            merged: st.merged,
          };
        },
        async approve(change) {
          scope.assertCurrent();
          const st = prState.get(change.number)!;
          approveWrites.push(change.number);
          st.approvedBy = 'synth-human';
        },
        async merge(change, executorProfileId) {
          scope.assertCurrent();
          const st = prState.get(change.number)!;
          const actor: 'human' | 'bot' = mode === 'human' ? 'human' : 'bot';
          mergeWrites.push({
            number: change.number,
            actor,
            executorProfileId: actor === 'bot' ? executorProfileId : undefined,
          });
          st.merged = {
            by: actor === 'bot' ? 'quest-gongshu[bot]' : 'synth-human',
            at: Date.now(),
            sha: mergeSha,
            url: `https://github.com/acme/quest/pull/${change.number}`,
          };
        },
      };
      return {
        humanLogin: 'synth-human',
        bindingId: `trusted-grant:${scope.ref.number}:${mode}:${scope.mergePolicyRevision ?? 0}`,
        provider,
      };
    },
  };

  let daemon: Awaited<ReturnType<typeof startTestDaemonServer>> | undefined;
  let client: QuestClient | undefined;
  try {
    daemon = await startTestDaemonServer({
      store,
      port: 0,
      changeAccess,
    });
    client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    await client.connect();

    const project = await client.bindProject({ rootPath: repoDir, name: 'quest' });
    const gongshu = await client.createProfile({ name: '公输', runtimeKind: 'codex' });
    const task = await client.createTask({
      projectId: project.id,
      title: 'Verify review + merge identity policy routing',
      description: 'M1 isolated trusted changeAccess verification',
      members: [{ roleId: gongshu.id }],
    });

    // 0. Unreviewed PR (#100, missing Mingjian independent review) cannot be approved (0 writes)
    await client.updateProjectMergePolicy(project.id, { githubMergePolicy: { mode: 'human' } });
    const c100 = await client.trackChange({
      taskId: task.id,
      url: 'https://github.com/acme/quest/pull/100',
      executorProfileId: gongshu.id,
      clientMsgId: 'bcd4-track-100',
    });
    const unreviewedRes = await client.approveChange(c100.id, {
      expectedRevision: c100.revision,
      expectedHeadSha: headSha,
      expectedMergeIdentityMode: 'human',
      expectedMergePolicyRevision: c100.mergePolicyRevision,
      action: 'approve_and_merge',
      clientMsgId: 'bcd4-unreviewed-100',
    });
    assert.equal(unreviewedRes.status, 'blocked');
    assert.equal(approveWrites.length, 0);
    assert.equal(mergeWrites.length, 0);

    // 1. Human merge policy: approve_only -> 1 approve, 0 merges; approve_and_merge -> human merges once
    const c101 = await client.trackChange({
      taskId: task.id,
      url: 'https://github.com/acme/quest/pull/101',
      executorProfileId: gongshu.id,
      clientMsgId: 'bcd4-track-101',
    });
    const approvedOnly = await client.approveChange(c101.id, {
      expectedRevision: c101.revision,
      expectedHeadSha: headSha,
      expectedMergeIdentityMode: 'human',
      expectedMergePolicyRevision: c101.mergePolicyRevision,
      action: 'approve_only',
      clientMsgId: 'bcd4-approve-only-101',
    });
    assert.deepEqual(approveWrites, [101]);
    assert.equal(mergeWrites.length, 0);

    await client.approveChange(c101.id, {
      expectedRevision: approvedOnly.revision,
      expectedHeadSha: headSha,
      expectedMergeIdentityMode: 'human',
      expectedMergePolicyRevision: approvedOnly.mergePolicyRevision,
      action: 'approve_and_merge',
      clientMsgId: 'bcd4-merge-human-101',
    });
    for (let i = 0; i < 40 && store.getChange(c101.id)?.change.status !== 'merged'; i += 1) {
      await delay(20);
    }
    assert.equal(store.getChange(c101.id)?.change.status, 'merged');
    assert.deepEqual(mergeWrites, [{ number: 101, actor: 'human', executorProfileId: undefined }]);

    // 2. Specified Bot merge policy: approve_and_merge routes to Gongshu Bot
    await client.updateProjectMergePolicy(project.id, {
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: gongshu.id },
    });
    const c102 = await client.trackChange({
      taskId: task.id,
      url: 'https://github.com/acme/quest/pull/102',
      executorProfileId: gongshu.id,
      clientMsgId: 'bcd4-track-102',
    });
    await client.approveChange(c102.id, {
      expectedRevision: c102.revision,
      expectedHeadSha: headSha,
      expectedMergeIdentityMode: 'agent_profile',
      expectedMergePolicyRevision: c102.mergePolicyRevision,
      action: 'approve_and_merge',
      clientMsgId: 'bcd4-merge-bot-102',
    });
    for (let i = 0; i < 40 && store.getChange(c102.id)?.change.status !== 'merged'; i += 1) {
      await delay(20);
    }
    assert.equal(store.getChange(c102.id)?.change.status, 'merged');
    assert.deepEqual(mergeWrites, [
      { number: 101, actor: 'human', executorProfileId: undefined },
      { number: 102, actor: 'bot', executorProfileId: gongshu.id },
    ]);

    // 3. Revoked session -> approve_and_merge fails with ZERO writes!
    const c103 = await client.trackChange({
      taskId: task.id,
      url: 'https://github.com/acme/quest/pull/103',
      executorProfileId: gongshu.id,
      clientMsgId: 'bcd4-track-103',
    });
    sessionLive = false;
    await assert.rejects(() =>
      client!.approveChange(c103.id, {
        expectedRevision: c103.revision,
        expectedHeadSha: headSha,
        expectedMergeIdentityMode: 'agent_profile',
        expectedMergePolicyRevision: c103.mergePolicyRevision,
        action: 'approve_and_merge',
        clientMsgId: 'bcd4-revoked-103',
      }),
    );
    assert.deepEqual(approveWrites, [101, 102]);
    assert.equal(mergeWrites.length, 2);
  } finally {
    client?.disconnect();
    await daemon?.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});
