import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { github, QUEST_PULL_QUERY } from '../../change-providers/github.js';
import type { Binding, Scope } from '../../change-providers/types.js';
import type { GitHubAppsFetchLike } from '../github-apps/index.js';
import { verifyGitHubAppJwt } from '../github-apps/jwt.js';
import {
  createInMemoryProtectedTokenStore,
  GitHubUserCredentialError,
} from '../github-user/index.js';
import { createDesktopGitHubBotServiceAdapter } from './bot-desktop-client.js';
import { runBrokerHostEntry } from './broker-host-entry.js';
import { createDesktopGitHubAuthServiceAdapter } from './desktop-client.js';
import { createLinuxUnixSocketHostAdapter } from './platform-adapters.js';
import type { GitHubChangeFetchLike } from './github-change-transport.js';
import type { FetchLike } from './github-device-transport.js';
import {
  buildLinuxBrokerHostRuntime,
  createBotIsolationGate,
  evaluateLinuxBrokerHostStartupPrerequisites,
  parseLinuxBrokerHostCliArgs,
  runLinuxBrokerPreflightCheck,
  startStandaloneLinuxBrokerService,
  type ChangeHostFactoryContext,
  type LinuxBrokerSecurityCheckDeps,
  type PreflightPathStat,
} from './linux-deploy-runtime.js';
import { createLinuxHumanVerificationProvider } from './linux-human-verification.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from './linux-peercred.js';
import {
  createLinuxDesktopSessionAttestor,
  type CommandRunner,
  type LinuxDesktopSessionAttestor,
  type ProcFileReader,
} from './linux-session-attestation.js';

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const SYNTHETIC_TOKEN = ['ghu', 'SyntheticHostWiringToken001'].join('_');

function makeSyntheticSecurityDeps(overrides: {
  readonly brokerUid: number;
  readonly statsByPath?: Readonly<Record<string, PreflightPathStat>>;
}): LinuxBrokerSecurityCheckDeps {
  const defaultDirStat: PreflightPathStat = {
    isDirectory: true,
    isFile: false,
    isSymbolicLink: false,
    mode: 0o755,
    uid: 0,
  };
  const defaultExecStat: PreflightPathStat = {
    isDirectory: false,
    isFile: true,
    isSymbolicLink: false,
    mode: 0o755,
    uid: 0,
  };
  const custom = overrides.statsByPath ?? {};

  return {
    platform: 'linux',
    currentUid: overrides.brokerUid,
    statPath(targetPath: string): PreflightPathStat | undefined {
      if (targetPath in custom) return custom[targetPath];
      if (targetPath === '/' || targetPath === '/run' || targetPath === '/usr' || targetPath === '/usr/bin' || targetPath === '/usr/lib' || targetPath === '/usr/lib/quest' || targetPath === '/var' || targetPath === '/var/lib' || targetPath === '/etc' || targetPath === '/etc/quest') {
        return defaultDirStat;
      }
      if (targetPath.endsWith('/run/quest-broker') || targetPath === '/run/quest-broker') {
        return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o755, uid: overrides.brokerUid };
      }
      if (targetPath === '/var/lib/quest-broker' || targetPath === '/var/lib/quest-broker/secrets') {
        return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o700, uid: overrides.brokerUid };
      }
      if (targetPath === '/var/lib/quest-broker/master.key') {
        return { isDirectory: false, isFile: true, isSymbolicLink: false, mode: 0o600, uid: overrides.brokerUid };
      }
      return defaultExecStat;
    },
    isExecutable: () => true,
  };
}

function makeBaseCliArgs(extra: readonly string[] = []): string[] {
  return [
    '--socket', '/run/quest-broker/auth.sock',
    '--bot-socket', '/run/quest-broker/bot.sock',
    '--change-socket', '/run/quest-broker/change.sock',
    '--decision-socket', '/run/quest-broker/decision.sock',
    '--decision-socket-mode', '0600',
    '--secret-dir', '/var/lib/quest-broker/secrets',
    '--master-key-file', '/var/lib/quest-broker/master.key',
    '--helper-bin', '/usr/lib/quest/linux-peercred-helper',
    '--expected-broker-uid', '999',
    '--trusted-client-uid', '1000',
    '--trusted-client-exe', '/usr/lib/quest/quest-desktop',
    '--trusted-parent-exe', '/usr/lib/quest/quest-launcher',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
    '--app-client-id', 'Iv1.testclient123',
    ...extra,
  ];
}

test('CLI switches keep device, bot, and change transports strictly independent and fail-closed by default', () => {
  const onlyDevice = parseLinuxBrokerHostCliArgs(makeBaseCliArgs(['--enable-github-transport']));
  assert.equal(onlyDevice.enableGitHubTransport, true);
  assert.equal(onlyDevice.enableGitHubBotTransport, false);
  assert.equal(onlyDevice.enableGitHubChangeTransport, false);
  assert.equal(onlyDevice.decisionSocketPath, '/run/quest-broker/decision.sock');
  assert.equal(onlyDevice.decisionSocketModeOctal, '0600');

  const rtDeviceOnly = buildLinuxBrokerHostRuntime(onlyDevice, {
    tokenStore: createInMemoryProtectedTokenStore(),
  });
  assert.equal(rtDeviceOnly.readiness.upstreamGitHubTransportEnabled, true);
  assert.equal(rtDeviceOnly.readiness.upstreamGitHubChangeTransportEnabled, false);

  const onlyChange = parseLinuxBrokerHostCliArgs(
    makeBaseCliArgs(['--enable-github-change-transport', '--github-change-http-timeout-ms', '9000']),
  );
  assert.equal(onlyChange.enableGitHubTransport, false);
  assert.equal(onlyChange.enableGitHubBotTransport, false);
  assert.equal(onlyChange.enableGitHubChangeTransport, true);
  assert.equal(onlyChange.githubChangeHttpTimeoutMs, 9000);

  const rtChangeOnly = buildLinuxBrokerHostRuntime(onlyChange, {
    tokenStore: createInMemoryProtectedTokenStore(),
  });
  assert.equal(rtChangeOnly.readiness.upstreamGitHubTransportEnabled, false);
  assert.equal(rtChangeOnly.readiness.upstreamGitHubChangeTransportEnabled, true);
});

test('preflight and startup checks validate decisionSocketPath distinctness, path-chain, and staging non-overlap', () => {
  const deps = makeSyntheticSecurityDeps({ brokerUid: 999 });

  // Valid distinct decisionSocketPath passes both preflight and startup checks
  const validConfig = parseLinuxBrokerHostCliArgs(makeBaseCliArgs());
  const preflightOk = runLinuxBrokerPreflightCheck(validConfig, deps);
  assert.equal(preflightOk.ok, true, `Unexpected issues: ${preflightOk.blockingIssues.join(',')}`);
  const startupOk = evaluateLinuxBrokerHostStartupPrerequisites(validConfig, deps);
  assert.equal(startupOk.ok, true);

  // Overlapping decisionSocketPath with changeSocketPath rejected
  const dupConfig = parseLinuxBrokerHostCliArgs(
    makeBaseCliArgs(['--decision-socket', '/run/quest-broker/change.sock']),
  );
  const dupPreflight = runLinuxBrokerPreflightCheck(dupConfig, deps);
  assert.equal(dupPreflight.ok, false);
  assert.ok(dupPreflight.blockingIssues.includes('socket_paths:duplicate_socket_paths'));

  // Overlapping decisionSocketPath with auth socketPath rejected
  const dupAuthConfig = parseLinuxBrokerHostCliArgs(
    makeBaseCliArgs(['--decision-socket', '/run/quest-broker/auth.sock']),
  );
  assert.equal(evaluateLinuxBrokerHostStartupPrerequisites(dupAuthConfig, deps).ok, false);

  // Non-normalized relative decisionSocketPath rejected
  const relConfig = parseLinuxBrokerHostCliArgs(
    makeBaseCliArgs(['--decision-socket', 'relative/decision.sock']),
  );
  const relPreflight = runLinuxBrokerPreflightCheck(relConfig, deps);
  assert.equal(relPreflight.ok, false);
  assert.ok(relPreflight.blockingIssues.includes('decision_socket:invalid_decision_socket_path'));

  // Group-writable parent directory for decisionSocketPath rejected
  const badParentDeps = makeSyntheticSecurityDeps({
    brokerUid: 999,
    statsByPath: {
      '/run/decision-bad': {
        isDirectory: true,
        isFile: false,
        isSymbolicLink: false,
        mode: 0o775,
        uid: 999,
      },
    },
  });
  const badParentConfig = parseLinuxBrokerHostCliArgs(
    makeBaseCliArgs(['--decision-socket', '/run/decision-bad/decision.sock']),
  );
  const badParentPreflight = runLinuxBrokerPreflightCheck(badParentConfig, badParentDeps);
  assert.equal(badParentPreflight.ok, false);
  assert.ok(
    badParentPreflight.blockingIssues.some((issue) => issue.startsWith('decision_socket_parent_dir:')),
    `Expected decision_socket_parent_dir blocking issue, got: ${badParentPreflight.blockingIssues.join(',')}`,
  );
});

test('standalone Linux broker wires ChangeHostFactoryContext accurately, enforces cross-request session/lock-screen/revocation, and fails closed when change transport is disabled', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED host wiring test');
    return;
  }

  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`Linux peercred helper binary unavailable in this environment: ${compiled.reason}`);
    return;
  }
  const helperBinaryPath = compiled.binaryPath;
  const rootDir = mkdtempSync(path.join(tmpdir(), 'quest-m368-host-wiring-'));
  const secretStoreDir = path.join(rootDir, 'secrets');
  const masterKeyFile = path.join(rootDir, 'master.key');
  const authSocketPath = path.join(rootDir, 'auth.sock');
  const changeSocketPath = path.join(rootDir, 'change.sock');
  const decisionSocketPath = path.join(rootDir, 'decision.sock');
  const masterKey = randomBytes(32);

  try {
    chmodSync(rootDir, 0o755);
    writeFileSync(masterKeyFile, masterKey.toString('hex'), { mode: 0o600 });
    chmodSync(masterKeyFile, 0o600);
    const { mkdirSync } = await import('node:fs');
    mkdirSync(secretStoreDir, { mode: 0o700 });
    chmodSync(secretStoreDir, 0o700);

    const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const brokerUid = selfUid;
    const clientUid = selfUid + 1;
    const daemonUid = selfUid + 2;
    const clientExe = helperBinaryPath;
    const parentExe = '/usr/lib/quest/quest-desktop';
    const daemonExe = '/usr/lib/quest/quest-daemon';

    let desktopLocked = false;
    let deviceFetchCalls = 0;
    let changeFetchCalls = 0;

    // Unprivileged sandbox runs both Unix socket ends under `selfUid`, so `SO_PEERCRED`
    // reports `peerCred.uid === selfUid`; `procReader` & `loginctl` model that real peer UID
    // while `securityDeps` & `evaluatePeerPolicy` represent distinct broker/client/daemon UIDs.
    const procReader: ProcFileReader = {
      readFile(filePath: string): string | undefined {
        const match = /^\/proc\/(\d+)\/(stat|status|cgroup|loginuid)$/.exec(filePath);
        if (!match) return undefined;
        const pid = Number(match[1]);
        const kind = match[2];
        if (pid === 9001) {
          if (kind === 'stat') return '9001 (quest-desktop) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1000 0 0';
          if (kind === 'status') return `Name:\tquest-desktop\nPPid:\t1\nTracerPid:\t0\nUid:\t${clientUid}\t${clientUid}\t${clientUid}\t${clientUid}\n`;
          if (kind === 'cgroup') return '0::/user.slice/user-1000.slice/session-7.scope\n';
          if (kind === 'loginuid') return `${clientUid}\n`;
        }
        if (kind === 'stat') return `${pid} (helper) S 9001 9001 9001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 2000 0 0`;
        if (kind === 'status') return `Name:\thelper\nPPid:\t9001\nTracerPid:\t0\nUid:\t${clientUid}\t${clientUid}\t${clientUid}\t${clientUid}\n`;
        if (kind === 'cgroup') return '0::/user.slice/user-1000.slice/session-7.scope\n';
        if (kind === 'loginuid') return `${clientUid}\n`;
        return undefined;
      },
      readLink(filePath: string): string | undefined {
        if (filePath === '/proc/9001/exe') return parentExe;
        if (/^\/proc\/\d+\/exe$/.test(filePath)) return clientExe;
        return undefined;
      },
    };

    const commandRunner: CommandRunner = async (bin, args) => {
      if (bin === '/usr/bin/loginctl') {
        return {
          exitCode: 0,
          stdout: [
            'Id=7',
            `User=${clientUid}`,
            'Name=alice',
            'State=active',
            `Active=${desktopLocked ? 'no' : 'yes'}`,
            `LockedHint=${desktopLocked ? 'yes' : 'no'}`,
            'Remote=no',
            'Type=wayland',
            'Class=user',
            'Seat=seat0',
          ].join('\n'),
          stderr: '',
        };
      }
      if (bin === '/usr/bin/pkcheck') {
        assert.ok(args.includes('--action-id'));
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' };
    };

    const deviceFetch: FetchLike = async (rawUrl, init) => {
      deviceFetchCalls += 1;
      if (init.method === 'POST' && rawUrl === 'https://github.com/login/device/code') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              device_code: 'dc_wiring_1',
              user_code: 'WIRE-5678',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
              interval: 5,
            }),
        };
      }
      if (init.method === 'POST' && rawUrl === 'https://github.com/login/oauth/access_token') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              access_token: SYNTHETIC_TOKEN,
              token_type: 'bearer',
              scope: 'repo',
            }),
        };
      }
      if (init.method === 'GET' && rawUrl === 'https://api.github.com/user') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              node_id: 'U_human_wiring_1',
              login: 'alice-human',
              type: 'User',
            }),
        };
      }
      if (init.method === 'GET' && rawUrl === 'https://api.github.com/repos/acme/quest') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              node_id: 'R_repo_wiring_1',
              full_name: 'acme/quest',
              archived: false,
              disabled: false,
              permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
            }),
        };
      }
      return { status: 404, redirected: false, text: async () => '{}' };
    };

    const changeFetch: GitHubChangeFetchLike = async (rawUrl, init) => {
      changeFetchCalls += 1;
      if (init.method === 'POST' && rawUrl === 'https://api.github.com/graphql') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              data: {
                repository: {
                  id: 'R_repo_wiring_1',
                  nameWithOwner: 'acme/quest',
                  pullRequest: {
                    number: 42,
                    title: 'Wire host change transport',
                    state: 'OPEN',
                    isDraft: false,
                    baseRefName: 'main',
                    baseRef: { target: { oid: BASE_SHA } },
                    headRefOid: HEAD_SHA,
                    author: { id: 'U_other_author' },
                    mergedAt: null,
                    mergedBy: null,
                    mergeCommit: null,
                    mergeable: 'MERGEABLE',
                    mergeStateStatus: 'CLEAN',
                    reviewDecision: 'REVIEW_REQUIRED',
                    latestOpinionatedReviews: { pageInfo: { hasNextPage: false }, nodes: [] },
                    commits: {
                      nodes: [{ commit: { oid: HEAD_SHA, statusCheckRollup: { state: 'SUCCESS' } } }],
                    },
                  },
                },
              },
            }),
        };
      }
      if (init.method === 'POST' && rawUrl === 'https://api.github.com/repos/acme/quest/pulls/42/reviews') {
        return { status: 200, redirected: false, text: async () => JSON.stringify({ id: 77, state: 'APPROVED' }) };
      }
      return { status: 404, redirected: false, text: async () => '{}' };
    };

    const executableFiles = new Set([
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
      clientExe,
      parentExe,
      daemonExe,
      helperBinaryPath,
    ]);
    const securityDeps: LinuxBrokerSecurityCheckDeps = {
      platform: 'linux',
      currentUid: brokerUid,
      statPath(targetPath: string): PreflightPathStat | undefined {
        if (targetPath === secretStoreDir) {
          return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o700, uid: brokerUid };
        }
        if (targetPath === masterKeyFile) {
          return { isDirectory: false, isFile: true, isSymbolicLink: false, mode: 0o600, uid: brokerUid };
        }
        if (targetPath === rootDir) {
          return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o755, uid: brokerUid };
        }
        if (targetPath === authSocketPath || targetPath === changeSocketPath || targetPath === decisionSocketPath) {
          return undefined;
        }
        if (executableFiles.has(targetPath)) {
          return { isDirectory: false, isFile: true, isSymbolicLink: false, mode: 0o755, uid: 0 };
        }
        return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o755, uid: 0 };
      },
      isExecutable: () => true,
    };

    // Part A: Missing daemon peer prerequisites -> ctx.daemonPeerEvaluator MUST be undefined (never fabricated)
    let capturedCtxWithoutDaemon: ChangeHostFactoryContext | undefined;
    const configNoDaemon = parseLinuxBrokerHostCliArgs([
      '--socket', authSocketPath,
      '--change-socket', changeSocketPath,
      '--decision-socket', decisionSocketPath,
      '--secret-dir', secretStoreDir,
      '--master-key-file', masterKeyFile,
      '--helper-bin', helperBinaryPath,
      '--expected-broker-uid', String(brokerUid),
      '--trusted-client-uid', String(clientUid),
      '--trusted-client-exe', clientExe,
      '--trusted-parent-exe', parentExe,
      '--loginctl-bin', '/usr/bin/loginctl',
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
      '--app-client-id', 'Iv1.testclient123',
      '--enable-github-transport',
      // Notice: --enable-github-change-transport NOT set, and daemon projection flags NOT set
    ]);

    const svcDisabledChange = await startStandaloneLinuxBrokerService(configNoDaemon, {
      platform: 'linux',
      securityDeps,
      runtimeOverrides: {
        procReader,
        commandRunner,
        fetchImpl: deviceFetch,
        changeFetchImpl: changeFetch,
        promptChannel: { open() {}, update() {} },
      },
      changeHostFactory: async (ctx) => {
        capturedCtxWithoutDaemon = ctx;
        return {
          socketPath: ctx.socketPath,
          close: async () => {},
        };
      },
    });
    try {
      assert.ok(capturedCtxWithoutDaemon);
      assert.equal(capturedCtxWithoutDaemon.decisionSocketPath, decisionSocketPath);
      assert.equal(capturedCtxWithoutDaemon.decisionSocketModeOctal, '0600');
      assert.equal(capturedCtxWithoutDaemon.daemonPeerEvaluator, undefined);
      assert.equal(svcDisabledChange.readiness.authHost.upstreamGitHubTransportEnabled, true);
      assert.equal(svcDisabledChange.readiness.authHost.upstreamGitHubChangeTransportEnabled, false);
    } finally {
      await svcDisabledChange.close();
    }

    // Part B: Full production entrypoint with --enable-github-change-transport & real daemonPeerEvaluator
    let capturedCtx: ChangeHostFactoryContext | undefined;
    let nowMs = 10_000;
    const stdoutLines: string[] = [];

    // Real desktop session attestor wrapped ONLY to map unprivileged sandbox UIDs
    // while running real /proc + loginctl + LockedHint verification.
    const rawAttestor = createLinuxDesktopSessionAttestor({
      loginctlPath: '/usr/bin/loginctl',
      trustedClientExePaths: [clientExe],
      trustedParentExePaths: [parentExe],
      requireTrustedParent: true,
      agentsRunUnderSeparateUid: true,
      allowElevatedWithOsHumanVerification: false,
      procReader,
      commandRunner,
    });
    const sandboxAttestor: LinuxDesktopSessionAttestor = {
      attestPeer(input) {
        return rawAttestor.attestPeer({
          selfCred: { ...input.selfCred, uid: brokerUid },
          peerCred: { ...input.peerCred, uid: clientUid, exe: clientExe },
        });
      },
      verifySubjectLive(input) {
        return rawAttestor.verifySubjectLive(input);
      },
    };

    const entryResult = await runBrokerHostEntry(
      [
        '--socket', authSocketPath,
        '--change-socket', changeSocketPath,
        '--decision-socket', decisionSocketPath,
        '--decision-socket-mode', '0600',
        '--secret-dir', secretStoreDir,
        '--master-key-file', masterKeyFile,
        '--helper-bin', helperBinaryPath,
        '--expected-broker-uid', String(brokerUid),
        '--trusted-client-uid', String(clientUid),
        '--trusted-client-exe', clientExe,
        '--trusted-parent-exe', parentExe,
        '--daemon-separate-uid',
        '--trusted-daemon-uid', String(daemonUid),
        '--trusted-daemon-exe', daemonExe,
        '--loginctl-bin', '/usr/bin/loginctl',
        '--human-verify-backend', 'polkit',
        '--human-verify-bin', '/usr/bin/pkcheck',
        '--agents-separate-uid',
        '--app-client-id', 'Iv1.testclient123',
        '--enable-github-transport',
        '--enable-github-change-transport',
      ],
      {
        platform: 'linux',
        registerSignals: false,
        writeStdout: (line) => stdoutLines.push(line),
        serviceOptions: {
          securityDeps,
          runtimeOverrides: {
            procReader,
            commandRunner,
            sessionAttestor: sandboxAttestor,
            fetchImpl: deviceFetch,
            changeFetchImpl: changeFetch,
            promptChannel: { open() {}, update() {} },
            evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
            clock: () => nowMs,
          },
          changeHostFactory: async (ctx) => {
            capturedCtx = ctx;
            return {
              socketPath: ctx.socketPath,
              close: async () => {},
            };
          },
        },
      },
    );

    assert.equal(entryResult.exitCode, 0);
    assert.ok(entryResult.service);
    assert.ok(capturedCtx);
    assert.equal(typeof capturedCtx.daemonPeerEvaluator, 'function');
    assert.equal(capturedCtx.decisionSocketPath, decisionSocketPath);

    try {
      const readyPayload = JSON.parse(stdoutLines[0] ?? '{}') as {
        ready: boolean;
        readiness: { authHost: { upstreamGitHubChangeTransportEnabled: boolean } };
      };
      assert.equal(readyPayload.ready, true);
      assert.equal(readyPayload.readiness.authHost.upstreamGitHubChangeTransportEnabled, true);

      // 1. Before Desktop auth socket connection: changeHost MUST fail closed (never guess by UID/first entry)
      //    and real-time isolationGuard MUST deny (never defaults to allowed: true).
      const expectedSessionId = `linux-logind:${clientUid}:7`;
      const expectedInitiatorId = `linux-user:${clientUid}:alice`;

      const guardBeforeAuth = capturedCtx.isolationGuard.verify();
      assert.equal(guardBeforeAuth.allowed, false);
      assert.equal(guardBeforeAuth.code, 'peer_auth_unverified');

      assert.equal(
        capturedCtx.authHost.resolveVerifiedHumanSession({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
        }),
        undefined,
      );

      assert.equal(
        await capturedCtx.authHost.resolveVerifiedHumanBinding({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
          repository: 'acme/quest',
        }),
        undefined,
      );

      assert.equal(
        capturedCtx.authHost.sessionVerifier.isSessionBoundAndLive({
          sessionId: expectedSessionId,
          initiatorId: expectedInitiatorId,
        }),
        false,
      );
      assert.throws(
        () => capturedCtx!.authHost.githubUserService.listBindingRefs(expectedSessionId, expectedInitiatorId),
        (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
      );

      // Forbidden enrollment/unbind operations on the minimal in-process adapter fail closed
      await assert.rejects(
        () =>
          capturedCtx!.authHost.githubUserService.startAuthorization({
            sessionId: expectedSessionId,
            initiatorId: expectedInitiatorId,
          }),
        (err: unknown) =>
          err instanceof GitHubUserCredentialError && err.code === 'operation_forbidden_in_change_context',
      );

      // 2. Connect Desktop client over real Unix auth socket and complete Device Flow
      const desktopAuthClient = createDesktopGitHubAuthServiceAdapter({
        platform: 'linux',
        adapter: createLinuxUnixSocketHostAdapter({
          socketPath: authSocketPath,
          helperBinaryPath,
          forbidSameUid: false,
        }),
      });
      const connectRes = await desktopAuthClient.requestAuthorization('connect', {
        platform: 'linux',
        requestId: 'req-wiring-1',
        sessionId: 'desktop-wiring-1',
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(connectRes.status, 'opened', JSON.stringify(connectRes));
      nowMs += 6_000;
      await entryResult.service.authHost.pollActiveFlowOnce();

      // Synchronous read-only resolveVerifiedHumanSession works BEFORE repo verification (empty authorizedRepositories, ZERO network calls!)
      const deviceCallsBeforeSessionResolve = deviceFetchCalls;
      const changeCallsBeforeSessionResolve = changeFetchCalls;
      const sessionBeforeRepo = capturedCtx.authHost.resolveVerifiedHumanSession({
        osSessionId: expectedSessionId,
        desktopSessionId: '7',
        uid: clientUid,
        subjectPid: 9001,
        subjectStartTimeTicks: '1000',
      });
      assert.ok(sessionBeforeRepo);
      assert.equal(sessionBeforeRepo.osSessionId, expectedSessionId);
      assert.equal(sessionBeforeRepo.initiatorId, expectedInitiatorId);
      assert.equal(sessionBeforeRepo.humanId, 'U_human_wiring_1');
      assert.equal(sessionBeforeRepo.humanLogin, 'alice-human');
      assert.deepEqual(sessionBeforeRepo.authorizedRepositories, []);
      assert.ok(!JSON.stringify(sessionBeforeRepo).includes(SYNTHETIC_TOKEN));
      assert.equal(deviceFetchCalls, deviceCallsBeforeSessionResolve);
      assert.equal(changeFetchCalls, changeCallsBeforeSessionResolve);

      // Mismatched OS subject fields on resolveVerifiedHumanSession MUST return undefined
      assert.equal(
        capturedCtx.authHost.resolveVerifiedHumanSession({
          osSessionId: expectedSessionId,
          desktopSessionId: '8',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
        }),
        undefined,
      );
      assert.equal(
        capturedCtx.authHost.resolveVerifiedHumanSession({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid + 1,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
        }),
        undefined,
      );

      const repoOk = await entryResult.service.authHost.verifyRepositoryAccess('acme/quest', {
        sessionId: expectedSessionId,
        initiatorId: expectedInitiatorId,
      });
      assert.equal(repoOk, true);

      // After verifyRepositoryAccess, resolveVerifiedHumanSession reflects authorizedRepositories with ZERO network calls
      const deviceCallsAfterRepo = deviceFetchCalls;
      const sessionAfterRepo = capturedCtx.authHost.resolveVerifiedHumanSession({
        osSessionId: expectedSessionId,
        desktopSessionId: '7',
        uid: clientUid,
        subjectPid: 9001,
        subjectStartTimeTicks: '1000',
      });
      assert.ok(sessionAfterRepo);
      assert.equal(sessionAfterRepo.bindingId, sessionBeforeRepo.bindingId);
      assert.deepEqual(sessionAfterRepo.authorizedRepositories, ['acme/quest']);
      assert.equal(deviceFetchCalls, deviceCallsAfterRepo);

      // 3. Cross-request calls from in-process changeHost (outside auth socket AsyncLocalStorage!)
      //    Real-time isolationGuard now allows routine operations, still denies high-risk operations.
      const guardWhenLive = capturedCtx.isolationGuard.verify();
      assert.equal(guardWhenLive.allowed, true);
      assert.equal(guardWhenLive.mode, 'os-isolated');
      assert.equal(guardWhenLive.highRiskVerified, false);

      const guardHighRisk = capturedCtx.isolationGuard.verify({ highRiskOperation: 'import_key' });
      assert.equal(guardHighRisk.allowed, false);
      assert.equal(guardHighRisk.code, 'high_risk_os_auth_required');

      // resolveVerifiedHumanBinding: exact OS desktop subject + controlled GET /repos returns non-secret binding + immutable repositoryId
      const resolved = await capturedCtx.authHost.resolveVerifiedHumanBinding({
        osSessionId: expectedSessionId,
        desktopSessionId: '7',
        uid: clientUid,
        subjectPid: 9001,
        subjectStartTimeTicks: '1000',
        repository: 'acme/quest',
      });
      assert.ok(resolved);
      assert.equal(resolved.sessionId, expectedSessionId);
      assert.equal(resolved.initiatorId, expectedInitiatorId);
      assert.equal(resolved.humanId, 'U_human_wiring_1');
      assert.equal(resolved.humanLogin, 'alice-human');
      assert.equal(resolved.repository, 'acme/quest');
      assert.equal(resolved.repositoryId, 'R_repo_wiring_1');
      assert.equal(resolved.canApprove, true);
      assert.ok(!JSON.stringify(resolved).includes(SYNTHETIC_TOKEN));

      // Mismatched subjectPid / subjectStartTimeTicks / desktopSessionId / uid MUST fail closed
      assert.equal(
        await capturedCtx.authHost.resolveVerifiedHumanBinding({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9999,
          subjectStartTimeTicks: '1000',
          repository: 'acme/quest',
        }),
        undefined,
      );
      assert.equal(
        await capturedCtx.authHost.resolveVerifiedHumanBinding({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '2222',
          repository: 'acme/quest',
        }),
        undefined,
      );
      assert.equal(
        await capturedCtx.authHost.resolveVerifiedHumanBinding({
          osSessionId: expectedSessionId,
          desktopSessionId: '8',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
          repository: 'acme/quest',
        }),
        undefined,
      );

      assert.equal(
        capturedCtx.authHost.sessionVerifier.isSessionBoundAndLive({
          sessionId: expectedSessionId,
          initiatorId: expectedInitiatorId,
        }),
        true,
      );
      assert.equal(
        await capturedCtx.authHost.sessionVerifier.verifySessionSubjectLive({
          sessionId: expectedSessionId,
          initiatorId: expectedInitiatorId,
        }),
        true,
      );

      // Wrong initiatorId MUST fail closed (exact session+initiator binding)
      assert.equal(
        capturedCtx.authHost.sessionVerifier.isSessionBoundAndLive({
          sessionId: expectedSessionId,
          initiatorId: 'linux-user:9999',
        }),
        false,
      );
      assert.throws(
        () => capturedCtx!.authHost.githubUserService.listBindingRefs(expectedSessionId, 'linux-user:9999'),
        (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
      );

      const refs = capturedCtx.authHost.githubUserService.listBindingRefs(
        expectedSessionId,
        expectedInitiatorId,
      );
      assert.equal(refs.length, 1);
      assert.ok(!JSON.stringify(refs).includes(SYNTHETIC_TOKEN));
      const bindingId = refs[0].bindingId;

      const readSend = capturedCtx.authHost.githubUserService.createScopedReadTransport({
        bindingId,
        sessionId: expectedSessionId,
        initiatorId: expectedInitiatorId,
        repository: 'acme/quest',
        number: 42,
      });

      const scope: Scope = {
        provider: 'github',
        origin: 'https://github.com',
        repository: 'acme/quest',
        repositoryId: 'R_repo_wiring_1',
        number: 42,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
      };
      const binding: Binding = {
        provider: 'github',
        repository: 'acme/quest',
        repositoryId: 'R_repo_wiring_1',
        number: 42,
        humanId: 'U_human_wiring_1',
        executorId: 'BOT_gongshu',
        executorProfileId: 'profile-gongshu',
        githubMergeMethod: 'squash',
        mergeIdentityMode: 'human',
        read: readSend,
        authorize: async () => undefined,
        review: async () => undefined,
      };

      const adapter = github(binding);
      const snapshot = await adapter.inspect();
      assert.equal(snapshot.headSha, HEAD_SHA);
      assert.equal(changeFetchCalls, 1);

      // 4. Lock screen mid-session -> async OS subject check immediately blocks read & write with ZERO upstream calls!
      const approveSend = capturedCtx.authHost.githubUserService.authorizePullRequestApproval({
        bindingId,
        sessionId: expectedSessionId,
        initiatorId: expectedInitiatorId,
        grant: {
          ...scope,
          operation: 'approve',
          humanId: 'U_human_wiring_1',
          title: 'Wire host change transport',
          review: 'OK',
          impact: 'Low',
          independentReview: 'passed',
        },
      });
      assert.ok(approveSend);

      desktopLocked = true;
      assert.equal(
        await capturedCtx.authHost.sessionVerifier.verifySessionSubjectLive({
          sessionId: expectedSessionId,
          initiatorId: expectedInitiatorId,
        }),
        false,
      );
      assert.equal(
        await capturedCtx.authHost.resolveVerifiedHumanBinding({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
          repository: 'acme/quest',
        }),
        undefined,
      );
      await assert.rejects(
        () =>
          readSend({
            url: 'https://api.github.com/graphql',
            method: 'POST',
            body: {
              query: QUEST_PULL_QUERY,
              variables: { owner: 'acme', name: 'quest', number: 42 },
            },
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(5000),
          }),
        (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
      );
      await assert.rejects(
        () => adapter.approve(approveSend, scope),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );
      assert.equal(changeFetchCalls, 1, 'Lock screen must block with zero upstream change calls');

      // Unlock screen -> approve succeeds cleanly
      desktopLocked = false;
      await adapter.approve(approveSend, scope);
      assert.equal(changeFetchCalls, 2);

      // 5. Permission drift on secretStoreDir immediately denies isolationGuard
      chmodSync(secretStoreDir, 0o755);
      const guardOnDrift = capturedCtx.isolationGuard.verify();
      assert.equal(guardOnDrift.allowed, false);
      assert.equal(guardOnDrift.code, 'secret_storage_not_isolated');
      chmodSync(secretStoreDir, 0o700);
      assert.equal(capturedCtx.isolationGuard.verify().allowed, true);

      // 6. Revoke session -> immediately denies isolationGuard, resolveVerifiedHumanSession, resolveVerifiedHumanBinding, and all cross-request reads/refs
      entryResult.service.revokeSession(expectedSessionId);
      const guardAfterRevoke = capturedCtx.isolationGuard.verify();
      assert.equal(guardAfterRevoke.allowed, false);
      assert.equal(guardAfterRevoke.code, 'peer_auth_unverified');
      assert.equal(
        capturedCtx.authHost.resolveVerifiedHumanSession({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
        }),
        undefined,
      );
      assert.equal(
        await capturedCtx.authHost.resolveVerifiedHumanBinding({
          osSessionId: expectedSessionId,
          desktopSessionId: '7',
          uid: clientUid,
          subjectPid: 9001,
          subjectStartTimeTicks: '1000',
          repository: 'acme/quest',
        }),
        undefined,
      );
      assert.equal(
        capturedCtx.authHost.sessionVerifier.isSessionBoundAndLive({
          sessionId: expectedSessionId,
          initiatorId: expectedInitiatorId,
        }),
        false,
      );
      assert.throws(
        () => capturedCtx!.authHost.githubUserService.listBindingRefs(expectedSessionId, expectedInitiatorId),
        (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
      );
      await assert.rejects(
        () =>
          readSend({
            url: 'https://api.github.com/graphql',
            method: 'POST',
            body: {
              query: QUEST_PULL_QUERY,
              variables: { owner: 'acme', name: 'quest', number: 42 },
            },
            redirect: 'error',
            cache: 'no-store',
            signal: AbortSignal.timeout(5000),
          }),
        (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
      );
      assert.equal(changeFetchCalls, 2);
    } finally {
      await entryResult.service.close();
      // 7. After service close -> isolationGuard MUST fail closed immediately
      const guardAfterClose = capturedCtx.isolationGuard.verify();
      assert.equal(guardAfterClose.allowed, false);
      assert.equal(guardAfterClose.code, 'unverified_platform_isolation');
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('same standalone host: empty-repo human session link -> explicit per-repo approve check + Bot staged import & cancel', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux-only real Unix socket SO_PEERCRED integration test');
    return;
  }

  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`Linux peercred helper unavailable: ${compiled.reason}`);
    return;
  }
  const helperBinaryPath = compiled.binaryPath;
  const rootDir = mkdtempSync(path.join(tmpdir(), 'quest-m368-base-integ-'));
  const socketsDir = path.join(rootDir, 'run');
  const secretStoreDir = path.join(rootDir, 'secrets');
  const botStagingDir = path.join(rootDir, 'bot-staging');
  const masterKeyFile = path.join(rootDir, 'master.key');
  const authSocketPath = path.join(socketsDir, 'auth.sock');
  const botSocketPath = path.join(socketsDir, 'bot.sock');
  const changeSocketPath = path.join(socketsDir, 'change.sock');
  const decisionSocketPath = path.join(socketsDir, 'decision.sock');

  try {
    chmodSync(rootDir, 0o755);
    mkdirSync(socketsDir, { mode: 0o755 });
    chmodSync(socketsDir, 0o755);
    mkdirSync(secretStoreDir, { mode: 0o700 });
    chmodSync(secretStoreDir, 0o700);
    mkdirSync(botStagingDir, { mode: 0o700 });
    chmodSync(botStagingDir, 0o700);
    writeFileSync(masterKeyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
    chmodSync(masterKeyFile, 0o600);

    const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const brokerUid = selfUid;
    const clientUid = selfUid + 1;
    const clientExe = helperBinaryPath;
    const parentExe = '/usr/lib/quest/quest-desktop';

    let cancelNextHighRiskPolkit = false;
    let deviceFetchCalls = 0;
    let nowMs = Date.now();

    const procReader: ProcFileReader = {
      readFile(filePath: string): string | undefined {
        const match = /^\/proc\/(\d+)\/(stat|status|cgroup|loginuid)$/.exec(filePath);
        if (!match) return undefined;
        const pid = Number(match[1]);
        const kind = match[2];
        if (pid === 9001) {
          if (kind === 'stat') return '9001 (quest-desktop) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1000 0 0';
          if (kind === 'status') return `Name:\tquest-desktop\nPPid:\t1\nTracerPid:\t0\nUid:\t${clientUid}\t${clientUid}\t${clientUid}\t${clientUid}\n`;
          if (kind === 'cgroup') return '0::/user.slice/user-1000.slice/session-7.scope\n';
          if (kind === 'loginuid') return `${clientUid}\n`;
        }
        if (kind === 'stat') return `${pid} (helper) S 9001 9001 9001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 2000 0 0`;
        if (kind === 'status') return `Name:\thelper\nPPid:\t9001\nTracerPid:\t0\nUid:\t${clientUid}\t${clientUid}\t${clientUid}\t${clientUid}\n`;
        if (kind === 'cgroup') return '0::/user.slice/user-1000.slice/session-7.scope\n';
        if (kind === 'loginuid') return `${clientUid}\n`;
        return undefined;
      },
      readLink(filePath: string): string | undefined {
        if (filePath === '/proc/9001/exe') return parentExe;
        if (/^\/proc\/\d+\/exe$/.test(filePath)) return clientExe;
        return undefined;
      },
    };

    const commandRunner: CommandRunner = async (bin, args) => {
      if (bin === '/usr/bin/loginctl') {
        return {
          exitCode: 0,
          stdout: [
            'Id=7',
            `User=${clientUid}`,
            'Name=alice',
            'State=active',
            'Active=yes',
            'LockedHint=no',
            'Remote=no',
            'Type=wayland',
            'Class=user',
            'Seat=seat0',
          ].join('\n'),
          stderr: '',
        };
      }
      if (bin === '/usr/bin/pkcheck') {
        const isHighRisk = args.includes('io.quest.credential-broker.high-risk');
        if (isHighRisk && cancelNextHighRiskPolkit) {
          return { exitCode: 126, stdout: '', stderr: 'dismissed' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    };

    const rawAttestor = createLinuxDesktopSessionAttestor({
      loginctlPath: '/usr/bin/loginctl',
      trustedClientExePaths: [clientExe],
      trustedParentExePaths: [parentExe],
      requireTrustedParent: true,
      agentsRunUnderSeparateUid: true,
      allowElevatedWithOsHumanVerification: false,
      procReader,
      commandRunner,
    });
    const sandboxAttestor: LinuxDesktopSessionAttestor = {
      attestPeer(input) {
        return rawAttestor.attestPeer({
          selfCred: { ...input.selfCred, uid: brokerUid },
          peerCred: { ...input.peerCred, uid: clientUid, exe: clientExe },
        });
      },
      verifySubjectLive(input) {
        return rawAttestor.verifySubjectLive(input);
      },
    };

    const rawHumanVerifier = createLinuxHumanVerificationProvider({
      backend: 'polkit',
      binaryPath: '/usr/bin/pkcheck',
      routineActionId: 'io.quest.credential-broker.routine',
      highRiskActionId: 'io.quest.credential-broker.high-risk',
      commandRunner,
      clock: () => nowMs,
    });
    const rawBotGate = createBotIsolationGate({
      expectedBrokerUid: brokerUid,
      trustedClientUids: [clientUid],
      trustedClientExePaths: [clientExe],
      secretStoreDir,
      sessionAttestor: sandboxAttestor,
      humanVerificationProvider: rawHumanVerifier,
    });
    const sandboxBotGate: typeof rawBotGate = {
      verifyPeerForBotOperation(req) {
        return rawBotGate.verifyPeerForBotOperation({
          ...req,
          selfCred: { ...req.selfCred, uid: brokerUid },
          peerCred: { ...req.peerCred, uid: clientUid, exe: clientExe },
        });
      },
      reverifyLiveSubjectForBotWrite(req) {
        return rawBotGate.reverifyLiveSubjectForBotWrite!({
          ...req,
          selfCred: { ...req.selfCred, uid: brokerUid },
          peerCred: { ...req.peerCred, uid: clientUid, exe: clientExe },
        });
      },
      invalidateSession(sid) {
        rawBotGate.invalidateSession(sid);
      },
    };

    const botKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const botPem = botKeyPair.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
    const stagedPemPath = path.join(botStagingDir, 'github-app-1001.pem');
    writeFileSync(stagedPemPath, botPem, { mode: 0o600 });
    chmodSync(stagedPemPath, 0o600);

    const botFetch: GitHubAppsFetchLike = async (rawUrl, init) => {
      const url = new URL(rawUrl);
      const bearer = (init.headers.Authorization ?? '').replace(/^Bearer\s+/, '');
      const owner = { id: 10, node_id: 'U_owner_10', login: 'acme', type: 'User' as const };
      const repo = {
        id: 4001,
        node_id: 'R_repo_wiring_1',
        full_name: 'acme/quest',
        owner,
        archived: false,
        disabled: false,
      };
      if (bearer.startsWith('ghs_')) {
        if (init.method === 'GET' && url.pathname === '/repos/acme/quest') {
          return { status: 200, redirected: false, text: async () => JSON.stringify(repo) };
        }
        return { status: 404, redirected: false, text: async () => '{}' };
      }
      const verified = verifyGitHubAppJwt(bearer, botKeyPair.publicKey);
      if (!verified.valid) {
        return { status: 401, redirected: false, text: async () => '{"message":"bad jwt"}' };
      }
      if (init.method === 'GET' && url.pathname === '/app') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              id: 1001,
              node_id: 'APP_node_gongshu',
              client_id: 'Iv1.gongshu1001',
              slug: 'gongshu-bot',
              name: 'Gongshu Bot',
              owner,
              permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
            }),
        };
      }
      if (init.method === 'GET' && url.pathname === '/users/gongshu-bot%5Bbot%5D') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              id: 2001,
              node_id: 'BOT_node_gongshu',
              login: 'gongshu-bot[bot]',
              type: 'Bot',
            }),
        };
      }
      if (init.method === 'GET' && url.pathname === '/app/installations') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify([
              {
                id: 3001,
                app_id: 1001,
                app_slug: 'gongshu-bot',
                account: owner,
                repository_selection: 'selected',
                permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
                suspended_at: null,
              },
            ]),
        };
      }
      if (init.method === 'GET' && url.pathname === '/app/installations/3001') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              id: 3001,
              app_id: 1001,
              app_slug: 'gongshu-bot',
              account: owner,
              repository_selection: 'selected',
              permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
              suspended_at: null,
            }),
        };
      }
      if (init.method === 'POST' && url.pathname === '/app/installations/3001/access_tokens') {
        return {
          status: 201,
          redirected: false,
          text: async () =>
            JSON.stringify({
              token: ['ghs', 'SyntheticBotToken1001'].join('_'),
              expires_at: new Date(nowMs + 30 * 60_000).toISOString(),
              permissions: { contents: 'write', pull_requests: 'write' },
              repository_selection: 'selected',
              repositories: [repo],
            }),
        };
      }
      return { status: 404, redirected: false, text: async () => '{}' };
    };

    const deviceFetch: FetchLike = async (rawUrl, init) => {
      deviceFetchCalls += 1;
      if (init.method === 'POST' && rawUrl === 'https://github.com/login/device/code') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              device_code: 'dc_base_1',
              user_code: 'BASE-1234',
              verification_uri: 'https://github.com/login/device',
              expires_in: 900,
              interval: 5,
            }),
        };
      }
      if (init.method === 'POST' && rawUrl === 'https://github.com/login/oauth/access_token') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              access_token: SYNTHETIC_TOKEN,
              token_type: 'bearer',
              scope: 'repo',
            }),
        };
      }
      if (init.method === 'GET' && rawUrl === 'https://api.github.com/user') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              node_id: 'U_human_base_1',
              login: 'alice-human',
              type: 'User',
            }),
        };
      }
      if (init.method === 'GET' && rawUrl === 'https://api.github.com/repos/acme/quest') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              node_id: 'R_repo_wiring_1',
              full_name: 'acme/quest',
              archived: false,
              disabled: false,
              permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
            }),
        };
      }
      return { status: 404, redirected: false, text: async () => '{}' };
    };

    const executableFiles = new Set([
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
      clientExe,
      parentExe,
      helperBinaryPath,
    ]);
    const securityDeps: LinuxBrokerSecurityCheckDeps = {
      platform: 'linux',
      currentUid: brokerUid,
      statPath(targetPath: string): PreflightPathStat | undefined {
        if (targetPath === secretStoreDir || targetPath === botStagingDir) {
          return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o700, uid: brokerUid };
        }
        if (targetPath === masterKeyFile) {
          return { isDirectory: false, isFile: true, isSymbolicLink: false, mode: 0o600, uid: brokerUid };
        }
        if (targetPath === rootDir || targetPath === socketsDir) {
          return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o755, uid: brokerUid };
        }
        if (
          targetPath === authSocketPath
          || targetPath === botSocketPath
          || targetPath === changeSocketPath
          || targetPath === decisionSocketPath
        ) {
          return undefined;
        }
        if (executableFiles.has(targetPath)) {
          return { isDirectory: false, isFile: true, isSymbolicLink: false, mode: 0o755, uid: 0 };
        }
        return { isDirectory: true, isFile: false, isSymbolicLink: false, mode: 0o755, uid: 0 };
      },
      isExecutable: () => true,
    };

    const cliConfig = parseLinuxBrokerHostCliArgs([
      '--socket', authSocketPath,
      '--bot-socket', botSocketPath,
      '--bot-pem-staging-dir', botStagingDir,
      '--change-socket', changeSocketPath,
      '--decision-socket', decisionSocketPath,
      '--secret-dir', secretStoreDir,
      '--master-key-file', masterKeyFile,
      '--helper-bin', helperBinaryPath,
      '--expected-broker-uid', String(brokerUid),
      '--trusted-client-uid', String(clientUid),
      '--trusted-client-exe', clientExe,
      '--trusted-parent-exe', parentExe,
      '--loginctl-bin', '/usr/bin/loginctl',
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
      '--app-client-id', 'Iv1.testclient123',
      '--enable-github-transport',
      '--enable-github-bot-transport',
      '--enable-github-change-transport',
    ]);

    let capturedCtx: ChangeHostFactoryContext | undefined;
    const service = await startStandaloneLinuxBrokerService(cliConfig, {
      platform: 'linux',
      securityDeps,
      botIsolationGateOverride: sandboxBotGate,
      runtimeOverrides: {
        procReader,
        commandRunner,
        sessionAttestor: sandboxAttestor,
        fetchImpl: deviceFetch,
        botFetchImpl: botFetch,
        promptChannel: { open() {}, update() {} },
        evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
        clock: () => nowMs,
      },
      changeHostFactory: async (ctx) => {
        capturedCtx = ctx;
        return { socketPath: ctx.socketPath, close: async () => {} };
      },
    });

    try {
      assert.ok(capturedCtx);
      assert.ok(service.botHost);

      const expectedSessionId = `linux-logind:${clientUid}:7`;

      // 1. Human Device Flow completes over auth socket (no repository verified yet -> empty authorizedRepositories)
      const desktopAuth = createDesktopGitHubAuthServiceAdapter({
        platform: 'linux',
        adapter: createLinuxUnixSocketHostAdapter({
          socketPath: authSocketPath,
          helperBinaryPath,
          forbidSameUid: false,
        }),
      });
      const connectRes = await desktopAuth.requestAuthorization('connect', {
        platform: 'linux',
        requestId: 'req-base-1',
        sessionId: 'desktop-base-1',
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(connectRes.status, 'opened');
      nowMs += 6_000;
      await service.authHost.pollActiveFlowOnce();

      // 2. Synchronous empty-repo session link (ZERO network calls, grants no repo permission)
      const callsBeforeLink = deviceFetchCalls;
      const linked = capturedCtx.authHost.resolveVerifiedHumanSession({
        osSessionId: expectedSessionId,
        desktopSessionId: '7',
        uid: clientUid,
        subjectPid: 9001,
        subjectStartTimeTicks: '1000',
      });
      assert.ok(linked);
      assert.deepEqual(linked.authorizedRepositories, []);
      assert.equal(deviceFetchCalls, callsBeforeLink);

      // 3. Explicit per-repo approval verification via controlled GET /repos/acme/quest
      const repoVerified = await capturedCtx.authHost.resolveVerifiedHumanBinding({
        osSessionId: expectedSessionId,
        desktopSessionId: '7',
        uid: clientUid,
        subjectPid: 9001,
        subjectStartTimeTicks: '1000',
        repository: 'acme/quest',
      });
      assert.ok(repoVerified);
      assert.equal(repoVerified.repository, 'acme/quest');
      assert.equal(repoVerified.repositoryId, 'R_repo_wiring_1');
      assert.equal(repoVerified.canApprove, true);

      // 4. Bot staged PEM cancel -> rejected, no binding created, staged PEM NOT consumed
      const desktopBot = createDesktopGitHubBotServiceAdapter({
        platform: 'linux',
        linux: {
          socketPath: botSocketPath,
          helperBinaryPath,
          forbidSameUid: false,
        },
      });
      const botStatusBefore = await desktopBot.getStatus({
        platform: 'linux',
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(botStatusBefore.state, 'ready');
      assert.equal(botStatusBefore.pemHandoffMode, 'broker_staged_app_id');

      cancelNextHighRiskPolkit = true;
      const cancelledImport = await desktopBot.importAndBind(
        {
          profileId: 'profile-gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          appId: 1001,
          repositories: ['acme/quest'],
          expectedExistingBinding: null,
        },
        { platform: 'linux', signal: AbortSignal.timeout(5_000) },
      );
      assert.equal(cancelledImport.status, 'locked', JSON.stringify(cancelledImport));
      assert.equal(service.botHost.getBindingRefForProfile('profile-gongshu'), undefined);
      assert.equal(existsSync(stagedPemPath), true, 'Cancelled import must not consume staged PEM');

      // 5. Bot staged PEM import succeeds -> binds gongshu-bot and consumes one-time staging copy
      cancelNextHighRiskPolkit = false;
      const boundImport = await desktopBot.importAndBind(
        {
          profileId: 'profile-gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          appId: 1001,
          repositories: ['acme/quest'],
          expectedExistingBinding: null,
        },
        { platform: 'linux', signal: AbortSignal.timeout(5_000) },
      );
      assert.equal(boundImport.status, 'bound', JSON.stringify(boundImport));
      assert.equal(service.botHost.getBindingRefForProfile('profile-gongshu')?.appSlug, 'gongshu-bot');
      assert.equal(existsSync(stagedPemPath), false, 'Successful import must consume one-time staged PEM');
    } finally {
      await service.close();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
