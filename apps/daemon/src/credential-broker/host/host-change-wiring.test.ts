import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { github, QUEST_PULL_QUERY } from '../../change-providers/github.js';
import type { Binding, Scope } from '../../change-providers/types.js';
import {
  createInMemoryProtectedTokenStore,
  GitHubUserCredentialError,
} from '../github-user/index.js';
import { runBrokerHostEntry } from './broker-host-entry.js';
import { createDesktopGitHubAuthServiceAdapter } from './desktop-client.js';
import { createLinuxUnixSocketHostAdapter } from './platform-adapters.js';
import type { GitHubChangeFetchLike } from './github-change-transport.js';
import type { FetchLike } from './github-device-transport.js';
import {
  buildLinuxBrokerHostRuntime,
  evaluateLinuxBrokerHostStartupPrerequisites,
  parseLinuxBrokerHostCliArgs,
  runLinuxBrokerPreflightCheck,
  startStandaloneLinuxBrokerService,
  type ChangeHostFactoryContext,
  type LinuxBrokerSecurityCheckDeps,
  type PreflightPathStat,
} from './linux-deploy-runtime.js';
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
