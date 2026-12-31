import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startIsolatedBrokerHost } from './broker-host.js';
import {
  buildLinuxBrokerHostRuntime,
  createBotIsolationGate,
  parseLinuxBrokerHostCliArgs,
} from './linux-deploy-runtime.js';
import { createLinuxHumanVerificationProvider } from './linux-human-verification.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from './linux-peercred.js';
import {
  createLinuxDesktopSessionAttestor,
  type ProcFileReader,
} from './linux-session-attestation.js';
import { createLinuxUnixSocketHostAdapter } from './platform-adapters.js';

function makeTemp0700Dir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

test('parseLinuxBrokerHostCliArgs and buildLinuxBrokerHostRuntime stay strictly fail-closed by default', () => {
  const minimal = parseLinuxBrokerHostCliArgs([
    '--socket', '/run/quest-broker/broker.sock',
    '--helper-bin', '/usr/lib/quest/linux-peercred-helper',
  ]);
  assert.equal(minimal.humanVerifyBackend, 'disabled');
  assert.equal(minimal.enableGitHubTransport, false);
  assert.equal(minimal.agentsRunUnderSeparateUid, false);
  assert.equal(minimal.allowElevatedWithOsHumanVerification, false);
  assert.equal(minimal.appClientId, 'quest-unconfigured-client');

  const runtime = buildLinuxBrokerHostRuntime(minimal);
  assert.deepEqual(runtime.readiness, {
    sessionAttestationConfigured: false,
    humanVerificationBackend: 'disabled',
    persistentTokenStoreConfigured: false,
    protectedPromptConfigured: false,
    upstreamGitHubTransportEnabled: false,
    agentsRunUnderSeparateUid: false,
    allowElevatedWithOsHumanVerification: false,
  });
  assert.equal(runtime.sessionAttestor, undefined);
  assert.equal(runtime.options.promptChannel, undefined);
  assert.equal(runtime.options.tokenStore, undefined);
});

test('end-to-end Linux deployable path: Unix socket + desktop session attestation + Polkit + protected prompt + AES-256-GCM persistence + controlled Device Flow', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED integration test');
    return;
  }
  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`C compiler unavailable in test environment: ${compiled.reason}`);
    return;
  }

  const sandboxDir = makeTemp0700Dir('quest-linux-deploy-e2e-');
  const secretDir = path.join(sandboxDir, 'secrets');
  const socketPath = path.join(sandboxDir, 'broker.sock');
  const masterKeyFile = path.join(sandboxDir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);
  // Create 0700 secretDir inside sandboxDir
  const secretDirCreated = mkdtempSync(path.join(sandboxDir, 'store-'));
  chmodSync(secretDirCreated, 0o700);
  void secretDir;

  let nowMs = 1_700_000_000_000;
  let sessionLocked = false;
  let parentExe = '/usr/lib/quest/quest-desktop';
  let polkitInteractiveCalls = 0;
  let polkitPassiveCalls = 0;
  const promptFrames: string[] = [];
  let devicePollCount = 0;

  const syntheticBrokerUid = typeof process.getuid === 'function' ? process.getuid() : 998;
  const syntheticClientUid = syntheticBrokerUid + 1;
  // Synthetic per-run value (never a real credential); generated to avoid static secret-like literals.
  const fakeAccessToken = `synthetic-${randomBytes(12).toString('hex')}`;

  const makeProcReader = (): ProcFileReader => ({
    readFile(filePath: string): string | undefined {
      if (filePath.endsWith('/stat')) {
        return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777888 0 0';
      }
      if (filePath.endsWith('/status')) {
        return `PPid:\t2000\nTracerPid:\t0\nUid:\t${syntheticClientUid}\t${syntheticClientUid}\t${syntheticClientUid}\t${syntheticClientUid}\n`;
      }
      if (filePath.endsWith('/cgroup')) {
        return '0::/user.slice/user-1000.slice/session-2.scope\n';
      }
      if (filePath.endsWith('/loginuid')) {
        return `${syntheticClientUid}\n`;
      }
      return undefined;
    },
    readLink(filePath: string): string | undefined {
      if (filePath === '/proc/2000/exe') return parentExe;
      if (filePath.endsWith('/exe')) return compiled.binaryPath;
      return undefined;
    },
  });

  const commandRunner = async (binary: string, args: readonly string[]) => {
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
          `LockedHint=${sessionLocked ? 'yes' : 'no'}`,
          'Seat=seat0',
        ].join('\n'),
        stderr: '',
      };
    }
    if (binary === '/usr/bin/pkcheck') {
      const interactive = args.includes('--allow-user-interaction');
      if (interactive) {
        polkitInteractiveCalls += 1;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      polkitPassiveCalls += 1;
      // Passive check before interactive grant fails with denied (requires user interaction)
      return { exitCode: 2, stdout: '', stderr: 'Authorization requires interaction' };
    }
    return { exitCode: 127, stdout: '', stderr: 'unknown' };
  };

  const fetchImpl = async (url: string) => ({
    status: 200,
    redirected: false,
    async text() {
      if (url === 'https://github.com/login/device/code') {
        return JSON.stringify({
          device_code: 'synth-device-code-001',
          user_code: 'WXYZ-5678',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 1,
        });
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        devicePollCount += 1;
        return JSON.stringify({
          access_token: fakeAccessToken,
          token_type: 'bearer',
          scope: '',
        });
      }
      if (url === 'https://api.github.com/user') {
        return JSON.stringify({
          node_id: 'MDQ6VXNlcjEwMDE=',
          login: 'alice-synth',
          type: 'User',
        });
      }
      return JSON.stringify({});
    },
  });

  const cliConfig = parseLinuxBrokerHostCliArgs([
    '--socket', socketPath,
    '--secret-dir', secretDirCreated,
    '--master-key-file', masterKeyFile,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(syntheticBrokerUid),
    '--trusted-client-uid', String(syntheticClientUid),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--prompt-helper-bin', '/usr/lib/quest/quest-protected-prompt',
    '--app-client-id', 'Iv1.synthetic001',
    '--enable-github-transport',
    '--allow-elevated-with-os-human-verify',
  ]);

  const makeRuntime = () => {
    const built = buildLinuxBrokerHostRuntime(cliConfig, {
      procReader: makeProcReader(),
      commandRunner,
      fetchImpl,
      clock: () => nowMs,
      deliverPromptFrame: async (frame) => {
        promptFrames.push(frame);
      },
      // Unprivileged sandbox runs both ends under current UID; wrap attestor & policy
      // to present synthetic distinct broker/client UIDs while still exercising real Unix socket SO_PEERCRED.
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
    // Wrap sessionAttestor to map real unprivileged UIDs to synthetic broker/client UIDs
    const rawAttestor = built.sessionAttestor!;
    const wrappedAttestor = {
      verifySubjectLive: rawAttestor.verifySubjectLive,
      async attestPeer(input: { readonly selfCred: { pid: number; uid: number; gid: number; exe?: string | null }; readonly peerCred: { pid: number; uid: number; gid: number; exe?: string | null } }) {
        return rawAttestor.attestPeer({
          selfCred: { ...input.selfCred, uid: syntheticBrokerUid },
          peerCred: { ...input.peerCred, uid: syntheticClientUid, exe: compiled.binaryPath },
        });
      },
    };
    return {
      ...built,
      options: {
        ...built.options,
        sessionAttestor: wrappedAttestor,
      },
    };
  };

  let host = await startIsolatedBrokerHost(makeRuntime().options);
  const client = createLinuxUnixSocketHostAdapter({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    forbidSameUid: false,
  });

  try {
    // 1. Passive get_status before interactive Polkit grant -> locked (never prompts)
    const lockedStatus = await client.getGitHubAuthStatus();
    assert.equal(lockedStatus.state, 'locked');
    assert.equal(lockedStatus.reason, 'human_verification_required');
    assert.equal(polkitPassiveCalls, 1);
    assert.equal(polkitInteractiveCalls, 0);

    // 2. Interactive connect -> triggers Polkit interactive auth, delivers userCode via stdin prompt
    const connectRes = await client.requestGitHubAuthorization('connect', { requestId: 'req-e2e-1' });
    assert.equal(connectRes.status, 'opened');
    assert.equal(polkitInteractiveCalls, 1);
    assert.equal(promptFrames.length, 1);
    assert.ok(promptFrames[0]!.includes('WXYZ-5678'));

    // 3. Poll Device Flow -> completes and persists encrypted token on disk (zero plaintext)
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(devicePollCount, 1);
    const rawCiphertext = readFileSync(path.join(secretDirCreated, 'github-user-tokens.enc.json'), 'utf8');
    assert.ok(!rawCiphertext.includes(fakeAccessToken));
    assert.ok(!rawCiphertext.includes('alice-synth'));

    // 4. Subsequent get_status hits routine Polkit cache and returns sanitized verified account
    const readyStatus = await client.getGitHubAuthStatus({ activeRequestId: 'req-e2e-1' });
    assert.equal(readyStatus.state, 'ready');
    assert.equal(readyStatus.reason, 'ok');
    assert.equal(readyStatus.account, 'alice-synth');
    assert.equal(readyStatus.activeFlowState, 'completed');
    assert.ok(!JSON.stringify(readyStatus).includes(fakeAccessToken));
    assert.ok(!JSON.stringify(readyStatus).includes('WXYZ-5678'));

    // 5. Desktop session becomes locked -> immediately rejected fail-closed
    sessionLocked = true;
    const afterLock = await client.getGitHubAuthStatus();
    assert.equal(afterLock.state, 'unavailable');
    assert.equal(afterLock.reason, 'isolation_unverified');
    sessionLocked = false;

    // 6. Ordinary same-UID shell spoofing (parentExe = /usr/bin/bash) -> immediately rejected fail-closed
    parentExe = '/usr/bin/bash';
    const spoofedStatus = await client.getGitHubAuthStatus();
    assert.equal(spoofedStatus.state, 'unavailable');
    assert.equal(spoofedStatus.reason, 'isolation_unverified');
    parentExe = '/usr/lib/quest/quest-desktop';

    // 7. Broker restart reloads encrypted token store from disk
    await host.close();
    host = await startIsolatedBrokerHost(makeRuntime().options);
    // After restart, interactive auth re-establishes Polkit routine grant (passive check returns locked first)
    const afterRestartLocked = await client.getGitHubAuthStatus();
    assert.equal(afterRestartLocked.state, 'locked');

    // 8. Interactive reauth after restart re-grants Polkit; persisted encrypted binding is visible
    const reauth = await client.requestGitHubAuthorization('reauthenticate', { requestId: 'req-e2e-2' });
    assert.equal(reauth.status, 'opened');
    const persisted = await client.getGitHubAuthStatus();
    assert.equal(persisted.state, 'ready');
    assert.equal(persisted.account, 'alice-synth');
    assert.equal(persisted.activeFlowState, 'pending');

    // 9. Desktop session locks while flow is pending -> poll re-verifies stable subject and drops flow,
    //    never contacting GitHub token endpoint.
    sessionLocked = true;
    nowMs += 6_000;
    const pollsBefore = devicePollCount;
    await host.pollActiveFlowOnce();
    assert.equal(host.activeFlowId(), undefined);
    assert.equal(devicePollCount, pollsBefore);
    sessionLocked = false;
  } finally {
    await host.close();
    rmSync(sandboxDir, { recursive: true, force: true });
    cleanupCachedLinuxPeerCredHelper();
  }
});

test('createBotIsolationGate enforces high-risk fresh Polkit verification and blocks spoofed peers for Track-B Bot integration', async () => {
  const brokerCred = { pid: 100, uid: 998, gid: 998, exe: '/usr/lib/quest/linux-peercred-helper' };
  const clientCred = { pid: 2222, uid: 1000, gid: 1000, exe: '/usr/lib/quest/linux-peercred-helper' };
  let parentExe = '/usr/lib/quest/quest-desktop';
  const pkcheckCalls: Array<readonly string[]> = [];
  let polkitShouldAllow = true;

  const procReader: ProcFileReader = {
    readFile(p: string) {
      if (p === '/proc/2222/stat') return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555666 0 0';
      if (p === '/proc/2222/status') return 'PPid:\t2000\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      if (p === '/proc/2222/cgroup') return '0::/user.slice/user-1000.slice/session-2.scope\n';
      if (p === '/proc/2000/stat') return '2000 (quest-desktop) S 1 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 444333 0 0';
      if (p === '/proc/2000/status') return 'PPid:\t1\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      return undefined;
    },
    readLink(p: string) {
      if (p === '/proc/2222/exe') return '/usr/lib/quest/linux-peercred-helper';
      if (p === '/proc/2000/exe') return parentExe;
      return undefined;
    },
  };

  const commandRunner = async (binary: string, args: readonly string[]) => {
    if (binary === '/usr/bin/loginctl') {
      return {
        exitCode: 0,
        stdout: 'Id=2\nUser=1000\nName=alice\nState=active\nType=wayland\nClass=user\nRemote=no\nActive=yes\nLockedHint=no\nSeat=seat0\n',
        stderr: '',
      };
    }
    pkcheckCalls.push(args);
    return { exitCode: polkitShouldAllow ? 0 : 1, stdout: '', stderr: '' };
  };

  const sessionAttestor = createLinuxDesktopSessionAttestor({
    loginctlPath: '/usr/bin/loginctl',
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    agentsRunUnderSeparateUid: true,
    procReader,
    commandRunner,
  });

  const humanVerificationProvider = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    routineCacheTtlMs: 60_000,
    commandRunner,
  });

  const gate = createBotIsolationGate({
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    sessionAttestor,
    humanVerificationProvider,
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o40700,
      uid: 998,
    }),
  });

  // 1. Routine Bot status query passes and caches routine grant
  const r1 = await gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'routine',
    action: 'bot.get_status',
  });
  assert.equal(r1.allowed, true);
  assert.equal(r1.coreCheck.allowed, true);
  assert.equal(pkcheckCalls.length, 1);

  // 2. High-risk PEM import NEVER uses routine cache and invokes high-risk Polkit action
  const hr1 = await gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'routine',
    highRiskOperation: 'import_key',
    action: 'bot.import_pem',
  });
  assert.equal(hr1.allowed, true);
  assert.equal(hr1.humanVerification?.tier, 'high_risk');
  assert.equal(pkcheckCalls.length, 2);
  assert.ok(pkcheckCalls[1]!.includes('com.quest.credential-broker.high-risk'));

  // 3. Polkit denial blocks high-risk key rotation
  polkitShouldAllow = false;
  const hrDenied = await gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'high_risk',
    highRiskOperation: 'rotate_key',
    action: 'bot.rotate_key',
  });
  assert.equal(hrDenied.allowed, false);
  assert.equal(hrDenied.decision.reason, 'human_verification_required');
  polkitShouldAllow = true;

  // 4. Shell parent spoofing is blocked even when Polkit would allow
  parentExe = '/usr/bin/bash';
  const spoofed = await gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'routine',
    action: 'bot.get_status',
  });
  assert.equal(spoofed.allowed, false);
  assert.ok(spoofed.assessment.findings.includes('shell_parent_detected'));
});

test('B2: createBotIsolationGate rejects in-flight attestPeer and Polkit routine/high_risk after invalidateSession without caching', async () => {
  type CmdRes = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
  const brokerCred = { pid: 100, uid: 998, gid: 998, exe: '/usr/lib/quest/linux-peercred-helper' };
  const clientCred = { pid: 2222, uid: 1000, gid: 1000, exe: '/usr/lib/quest/linux-peercred-helper' };
  const activeSessionStdout = 'Id=2\nUser=1000\nName=alice\nState=active\nType=wayland\nClass=user\nRemote=no\nActive=yes\nLockedHint=no\nSeat=seat0\n';

  let holdLoginctl = false;
  let resolveLoginctl: ((res: CmdRes) => void) | undefined;
  let holdPkcheck = false;
  let resolvePkcheck: ((res: CmdRes) => void) | undefined;
  let pkcheckCalls = 0;

  const procReader: ProcFileReader = {
    readFile(p: string) {
      if (p === '/proc/2222/stat') return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555666 0 0';
      if (p === '/proc/2222/status') return 'PPid:\t2000\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      if (p === '/proc/2222/cgroup') return '0::/user.slice/user-1000.slice/session-2.scope\n';
      if (p === '/proc/2000/stat') return '2000 (quest-desktop) S 1 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 444333 0 0';
      if (p === '/proc/2000/status') return 'PPid:\t1\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      if (p === '/proc/2000/status') return 'PPid:\t1\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      return undefined;
    },
    readLink(p: string) {
      if (p === '/proc/2222/exe') return '/usr/lib/quest/linux-peercred-helper';
      if (p === '/proc/2000/exe') return '/usr/lib/quest/quest-desktop';
      return undefined;
    },
  };

  const commandRunner = async (binary: string): Promise<CmdRes> => {
    if (binary === '/usr/bin/loginctl') {
      if (holdLoginctl) {
        holdLoginctl = false;
        return new Promise<CmdRes>((resolve) => {
          resolveLoginctl = resolve;
        });
      }
      return { exitCode: 0, stdout: activeSessionStdout, stderr: '' };
    }
    pkcheckCalls += 1;
    if (holdPkcheck) {
      holdPkcheck = false;
      return new Promise<CmdRes>((resolve) => {
        resolvePkcheck = resolve;
      });
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const sessionAttestor = createLinuxDesktopSessionAttestor({
    loginctlPath: '/usr/bin/loginctl',
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
    agentsRunUnderSeparateUid: true,
    procReader,
    commandRunner,
  });

  const humanVerificationProvider = createLinuxHumanVerificationProvider({
    backend: 'polkit',
    binaryPath: '/usr/bin/pkcheck',
    routineCacheTtlMs: 60_000,
    commandRunner,
  });

  const gate = createBotIsolationGate({
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    sessionAttestor,
    humanVerificationProvider,
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o40700,
      uid: 998,
    }),
  });

  // 1. Invalidate while attestPeer (loginctl) is in flight -> denied without invoking Polkit
  holdLoginctl = true;
  const pAttest = gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'routine',
    action: 'bot.get_status',
  });
  gate.invalidateSession('linux-logind:1000:2');
  resolveLoginctl!({ exitCode: 0, stdout: activeSessionStdout, stderr: '' });
  const rAttest = await pAttest;
  assert.equal(rAttest.allowed, false);
  assert.equal(rAttest.decision.reason, 'human_verification_required');
  assert.equal(pkcheckCalls, 0);

  // 2. Invalidate while Polkit high_risk is in flight -> denied even if pkcheck exits 0
  holdPkcheck = true;
  const pHr = gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'high_risk',
    highRiskOperation: 'import_key',
    action: 'bot.import_pem',
  });
  // Allow attestPeer microtask to advance to pkcheck
  await new Promise((r) => setImmediate(r));
  gate.invalidateSession('linux-logind:1000:2');
  resolvePkcheck!({ exitCode: 0, stdout: '', stderr: '' });
  const rHr = await pHr;
  assert.equal(rHr.allowed, false);
  assert.equal(rHr.decision.reason, 'human_verification_required');
  assert.equal(pkcheckCalls, 1);

  // 3. Control: subsequent fresh call succeeds cleanly (no stale cache from #2)
  const rFresh = await gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'routine',
    action: 'bot.get_status',
  });
  assert.equal(rFresh.allowed, true);
  assert.equal(rFresh.humanVerification?.cached, false);
  assert.equal(pkcheckCalls, 2);
});

test('B3: createBotIsolationGate re-verifies desktop subject liveness after Polkit returns (mid-auth lock/exit rejected vs live control)', async () => {
  type CmdRes = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
  const brokerCred = { pid: 100, uid: 998, gid: 998, exe: '/usr/lib/quest/linux-peercred-helper' };
  const clientCred = { pid: 2222, uid: 1000, gid: 1000, exe: '/usr/lib/quest/linux-peercred-helper' };

  let sessionLocked = false;
  let desktopExited = false;
  let holdPkcheck = false;
  let resolvePkcheck: ((res: CmdRes) => void) | undefined;

  const procReader: ProcFileReader = {
    readFile(p: string) {
      if (p === '/proc/2222/stat') return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555666 0 0';
      if (p === '/proc/2222/status') return 'PPid:\t2000\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      if (p === '/proc/2222/cgroup') return '0::/user.slice/user-1000.slice/session-2.scope\n';
      if (p === '/proc/2000/stat') {
        return desktopExited ? undefined : '2000 (quest-desktop) S 1 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 444333 0 0';
      }
      if (p === '/proc/2000/status') {
        return desktopExited ? undefined : 'PPid:\t1\nTracerPid:\t0\nUid:\t1000\t1000\t1000\t1000\n';
      }
      return undefined;
    },
    readLink(p: string) {
      if (p === '/proc/2222/exe') return '/usr/lib/quest/linux-peercred-helper';
      if (p === '/proc/2000/exe') return desktopExited ? undefined : '/usr/lib/quest/quest-desktop';
      return undefined;
    },
  };

  const commandRunner = async (binary: string): Promise<CmdRes> => {
    if (binary === '/usr/bin/loginctl') {
      return {
        exitCode: 0,
        stdout: `Id=2\nUser=1000\nName=alice\nState=active\nType=wayland\nClass=user\nRemote=no\nActive=yes\nLockedHint=${sessionLocked ? 'yes' : 'no'}\nSeat=seat0\n`,
        stderr: '',
      };
    }
    if (holdPkcheck) {
      holdPkcheck = false;
      return new Promise<CmdRes>((resolve) => {
        resolvePkcheck = resolve;
      });
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const gate = createBotIsolationGate({
    expectedBrokerUid: 998,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
    sessionAttestor: createLinuxDesktopSessionAttestor({
      loginctlPath: '/usr/bin/loginctl',
      trustedClientExePaths: ['/usr/lib/quest/linux-peercred-helper'],
      trustedParentExePaths: ['/usr/lib/quest/quest-desktop'],
      agentsRunUnderSeparateUid: true,
      procReader,
      commandRunner,
    }),
    humanVerificationProvider: createLinuxHumanVerificationProvider({
      backend: 'polkit',
      binaryPath: '/usr/bin/pkcheck',
      routineCacheTtlMs: 0,
      commandRunner,
    }),
    statSecretStoreDir: () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o40700,
      uid: 998,
    }),
  });

  // 1. Desktop locks while Polkit high_risk is in flight -> denied even though pkcheck exits 0
  holdPkcheck = true;
  const pLock = gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'high_risk',
    highRiskOperation: 'import_key',
    action: 'bot.import_pem',
  });
  await new Promise((r) => setImmediate(r));
  sessionLocked = true;
  resolvePkcheck!({ exitCode: 0, stdout: '', stderr: '' });
  const rLock = await pLock;
  assert.equal(rLock.allowed, false);
  sessionLocked = false;

  // 2. Desktop process exits while Polkit is in flight -> denied
  holdPkcheck = true;
  const pExit = gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'high_risk',
    highRiskOperation: 'rotate_key',
    action: 'bot.rotate_key',
  });
  await new Promise((r) => setImmediate(r));
  desktopExited = true;
  resolvePkcheck!({ exitCode: 0, stdout: '', stderr: '' });
  const rExit = await pExit;
  assert.equal(rExit.allowed, false);
  desktopExited = false;

  // 3. Control: desktop stays live & unlocked -> allowed
  const rOk = await gate.verifyPeerForBotOperation({
    selfCred: brokerCred,
    peerCred: clientCred,
    tier: 'high_risk',
    highRiskOperation: 'import_key',
    action: 'bot.import_pem',
  });
  assert.equal(rOk.allowed, true);
});

test('B3: broker host re-verifies desktop liveness after Polkit, before prompt, before token commit, and before repo expansion (zero writes on mid-await loss vs normal control)', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED integration test');
    return;
  }
  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`C compiler unavailable in test environment: ${compiled.reason}`);
    return;
  }

  const sandboxDir = makeTemp0700Dir('quest-linux-b3-e2e-');
  const secretDir = mkdtempSync(path.join(sandboxDir, 'store-'));
  chmodSync(secretDir, 0o700);
  const socketPath = path.join(sandboxDir, 'broker.sock');
  const masterKeyFile = path.join(sandboxDir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const syntheticBrokerUid = typeof process.getuid === 'function' ? process.getuid() : 998;
  const syntheticClientUid = syntheticBrokerUid + 1;
  const fakeAccessToken = `synthetic-${randomBytes(12).toString('hex')}`;

  let nowMs = 1_700_000_000_000;
  let sessionLocked = false;
  let desktopExited = false;
  let lockOnPkcheck = false;
  let lockOnDeviceCode = false;
  let exitOnFetchUser = false;
  let lockOnFetchRepo = false;
  const promptFrames: string[] = [];
  let deviceCodeCalls = 0;

  const procReader: ProcFileReader = {
    readFile(filePath: string): string | undefined {
      if (filePath === '/proc/2000/stat') {
        return desktopExited ? undefined : '2000 (quest-desktop) S 1 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 444333 0 0';
      }
      if (filePath === '/proc/2000/status') {
        return desktopExited ? undefined : `PPid:\t1\nTracerPid:\t0\nUid:\t${syntheticClientUid}\t${syntheticClientUid}\t${syntheticClientUid}\t${syntheticClientUid}\n`;
      }
      if (filePath.endsWith('/stat')) {
        return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777888 0 0';
      }
      if (filePath.endsWith('/status')) {
        return `PPid:\t2000\nTracerPid:\t0\nUid:\t${syntheticClientUid}\t${syntheticClientUid}\t${syntheticClientUid}\t${syntheticClientUid}\n`;
      }
      if (filePath.endsWith('/cgroup')) {
        return `0::/user.slice/user-${syntheticClientUid}.slice/session-2.scope\n`;
      }
      return undefined;
    },
    readLink(filePath: string): string | undefined {
      if (filePath === '/proc/2000/exe') return desktopExited ? undefined : '/usr/lib/quest/quest-desktop';
      if (filePath.endsWith('/exe')) return compiled.binaryPath;
      return undefined;
    },
  };

  const commandRunner = async (binary: string) => {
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
          `LockedHint=${sessionLocked ? 'yes' : 'no'}`,
          'Seat=seat0',
        ].join('\n'),
        stderr: '',
      };
    }
    if (binary === '/usr/bin/pkcheck') {
      if (lockOnPkcheck) {
        lockOnPkcheck = false;
        sessionLocked = true;
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    return { exitCode: 127, stdout: '', stderr: 'unknown' };
  };

  const fetchImpl = async (url: string) => ({
    status: 200,
    redirected: false,
    async text() {
      if (url === 'https://github.com/login/device/code') {
        deviceCodeCalls += 1;
        if (lockOnDeviceCode) {
          lockOnDeviceCode = false;
          sessionLocked = true;
        }
        return JSON.stringify({
          device_code: 'synth-dc-b3',
          user_code: 'B3OK-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        });
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        return JSON.stringify({
          access_token: fakeAccessToken,
          token_type: 'bearer',
          scope: '',
        });
      }
      if (url === 'https://api.github.com/user') {
        if (exitOnFetchUser) {
          exitOnFetchUser = false;
          desktopExited = true;
        }
        return JSON.stringify({
          node_id: 'MDQ6VXNlcjEwMDE=',
          login: 'alice-synth',
          type: 'User',
        });
      }
      if (url === 'https://api.github.com/repos/acme/quest') {
        if (lockOnFetchRepo) {
          lockOnFetchRepo = false;
          sessionLocked = true;
        }
        return JSON.stringify({
          node_id: 'R_kgDOQuest001',
          full_name: 'acme/quest',
          permissions: { pull: true, triage: true, push: true, maintain: false, admin: false },
        });
      }
      return JSON.stringify({});
    },
  });

  const cliConfig = parseLinuxBrokerHostCliArgs([
    '--socket', socketPath,
    '--secret-dir', secretDir,
    '--master-key-file', masterKeyFile,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(syntheticBrokerUid),
    '--trusted-client-uid', String(syntheticClientUid),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--routine-cache-ttl-ms', '0',
    '--prompt-helper-bin', '/usr/lib/quest/quest-protected-prompt',
    '--app-client-id', 'Iv1.synthetic001',
    '--enable-github-transport',
    '--allow-elevated-with-os-human-verify',
  ]);

  const built = buildLinuxBrokerHostRuntime(cliConfig, {
    procReader,
    commandRunner,
    fetchImpl,
    clock: () => nowMs,
    deliverPromptFrame: async (frame) => {
      promptFrames.push(frame);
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

  const rawAttestor = built.sessionAttestor!;
  const host = await startIsolatedBrokerHost({
    ...built.options,
    sessionAttestor: {
      verifySubjectLive: rawAttestor.verifySubjectLive,
      attestPeer(input) {
        return rawAttestor.attestPeer({
          selfCred: { ...input.selfCred, uid: syntheticBrokerUid },
          peerCred: { ...input.peerCred, uid: syntheticClientUid, exe: compiled.binaryPath },
        });
      },
    },
  });

  const client = createLinuxUnixSocketHostAdapter({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    forbidSameUid: false,
  });
  const encStorePath = path.join(secretDir, 'github-user-tokens.enc.json');
  const session = {
    sessionId: `linux-logind:${syntheticClientUid}:2`,
    initiatorId: `linux-user:${syntheticClientUid}:alice`,
  };

  try {
    // 1. Mid-Polkit lock -> connect fails with unavailable, zero device-code request, zero prompt
    lockOnPkcheck = true;
    const rAfterPolkitLock = await client.requestGitHubAuthorization('connect', { requestId: 'req-b3-1' });
    assert.equal(rAfterPolkitLock.status, 'unavailable');
    assert.equal(deviceCodeCalls, 0);
    assert.equal(promptFrames.length, 0);
    sessionLocked = false;

    // 2. Mid-device-code HTTP lock -> guardedPromptChannel aborts before prompt delivery, zero activeFlow
    lockOnDeviceCode = true;
    const rBeforePromptLock = await client.requestGitHubAuthorization('connect', { requestId: 'req-b3-2' });
    assert.equal(rBeforePromptLock.status, 'failed');
    assert.equal(deviceCodeCalls, 1);
    assert.equal(promptFrames.length, 0);
    assert.equal(host.activeFlowId(), undefined);
    sessionLocked = false;

    // 3. Mid-poll desktop exit (during GET /user) -> token discarded, ZERO write to encrypted store
    const rStartForExit = await client.requestGitHubAuthorization('connect', { requestId: 'req-b3-3' });
    assert.equal(rStartForExit.status, 'opened');
    assert.equal(promptFrames.length, 1);
    exitOnFetchUser = true;
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(host.activeFlowId(), undefined);
    assert.equal(existsSync(encStorePath), false);
    desktopExited = false;

    // 4. Normal control: connect + poll commits encrypted binding cleanly
    const rControl = await client.requestGitHubAuthorization('connect', { requestId: 'req-b3-4' });
    assert.equal(rControl.status, 'opened');
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(existsSync(encStorePath), true);
    const readyBeforeRepo = await client.getGitHubAuthStatus();
    assert.equal(readyBeforeRepo.state, 'ready');
    assert.equal(readyBeforeRepo.account, 'alice-synth');
    assert.deepEqual(readyBeforeRepo.repositories, []);

    // 5. Mid-repo-verification lock (during GET /repos/acme/quest) -> ZERO repo expansion
    lockOnFetchRepo = true;
    const repoDenied = await host.verifyRepositoryAccess('acme/quest', session);
    assert.equal(repoDenied, false);
    sessionLocked = false;
    const statusAfterDeniedRepo = await client.getGitHubAuthStatus();
    assert.deepEqual(statusAfterDeniedRepo.repositories, []);

    // 6. Normal control: repo verification while live & unlocked expands authorizedRepositories
    const repoAllowed = await host.verifyRepositoryAccess('acme/quest', session);
    assert.equal(repoAllowed, true);
    const statusAfterAllowedRepo = await client.getGitHubAuthStatus();
    assert.deepEqual(statusAfterAllowedRepo.repositories, ['acme/quest']);
  } finally {
    await host.close();
    rmSync(sandboxDir, { recursive: true, force: true });
    cleanupCachedLinuxPeerCredHelper();
  }
});
