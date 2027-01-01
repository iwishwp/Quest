import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createTrustedPemImportFromBytes,
  GitHubAppsCredentialService,
  type GitHubAppsFetchLike,
  type GitHubHttpClient,
} from '../github-apps/index.js';
import { createCrossProcessBotIdentitySource } from '../integration/bot-identity-bridge.js';
import { runBrokerHostEntry } from './broker-host-entry.js';
import {
  parseBotBrokerIpcResponse,
  serializeBotBrokerIpcMessage,
} from './bot-protocol.js';
import {
  createLinuxDaemonProjectionPeerEvaluator,
  evaluateLinuxBrokerHostStartupPrerequisites,
  isGenericInterpreterPath,
  parseLinuxBrokerHostCliArgs,
  runLinuxBrokerPreflightCheck,
  startStandaloneLinuxBrokerService,
  type BotIsolationGate,
  type LinuxBrokerHostCliConfig,
  type LinuxBrokerSecurityCheckDeps,
  type PreflightPathStat,
  verifyLinuxTrustedPathChain,
} from './linux-deploy-runtime.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
  sendLinuxPeerCredRequest,
} from './linux-peercred.js';
import type { ProcFileReader } from './linux-session-attestation.js';

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY_PATH = path.resolve(
  HOST_DIR,
  '../../../dist/credential-broker/host/broker-host-entry.js',
);

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

function makeTemp0700Dir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * Programmatic test-only security stat map simulating a root-provisioned Linux
 * host layout for isolated non-root sandbox tests. Production `broker-host-entry`
 * NEVER uses this; it always stats the real OS filesystem and checks `process.getuid()`.
 */
function createSyntheticTrustedSecurityDeps(params: {
  readonly brokerUid: number;
  readonly rootOwnedExecutables: readonly string[];
  readonly brokerOwned0700Dirs: readonly string[];
  readonly brokerOwned0600Files: readonly string[];
  readonly socketParentDirs: readonly string[];
  readonly rootOwnedClientConfigs?: Readonly<Record<string, string>>;
}): LinuxBrokerSecurityCheckDeps {
  const stats = new Map<string, PreflightPathStat>();
  const executables = new Set<string>();

  const registerAncestors = (targetPath: string, ownerUid = 0) => {
    let cur = path.posix.dirname(targetPath);
    while (true) {
      if (!stats.has(cur)) {
        stats.set(cur, {
          isFile: false,
          isDirectory: true,
          isSymbolicLink: false,
          mode: 0o040755,
          uid: ownerUid,
        });
      }
      if (cur === '/') break;
      const next = path.posix.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  };

  for (const exe of params.rootOwnedExecutables) {
    registerAncestors(exe, 0);
    stats.set(exe, {
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false,
      mode: 0o100755,
      uid: 0,
    });
    executables.add(exe);
  }
  for (const dir of params.brokerOwned0700Dirs) {
    registerAncestors(dir, 0);
    stats.set(dir, {
      isFile: false,
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o040700,
      uid: params.brokerUid,
    });
  }
  for (const file of params.brokerOwned0600Files) {
    registerAncestors(file, 0);
    stats.set(file, {
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false,
      mode: 0o100600,
      uid: params.brokerUid,
    });
  }
  for (const dir of params.socketParentDirs) {
    registerAncestors(dir, 0);
    stats.set(dir, {
      isFile: false,
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o040750,
      uid: params.brokerUid,
    });
  }
  for (const cfgPath of Object.keys(params.rootOwnedClientConfigs ?? {})) {
    registerAncestors(cfgPath, 0);
    stats.set(cfgPath, {
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false,
      mode: 0o100644,
      uid: 0,
    });
  }

  return {
    platform: 'linux',
    currentUid: params.brokerUid,
    statPath: (p) => stats.get(p),
    isExecutable: (p) => executables.has(p),
    readTextFile: (p) => params.rootOwnedClientConfigs?.[p],
  };
}

function runCompiledEntryOnce(
  args: readonly string[],
  envExtra: Record<string, string> = {},
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_ENTRY_PATH, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...envExtra },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

function createSyntheticBotHttp(): GitHubHttpClient {
  return async (req) => {
    const url = new URL(req.url);
    const json = (status: number, body: unknown) => ({
      status,
      redirected: false,
      async json() {
        return body;
      },
    });
    if (url.pathname === '/app') {
      return json(200, {
        id: 7001,
        node_id: 'APP_node_7001',
        client_id: 'Iv1.7001gongshu',
        slug: 'gongshu-ai',
        name: 'Gongshu AI',
        owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
    }
    if (url.pathname === '/users/gongshu-ai%5Bbot%5D') {
      return json(200, {
        id: 9001,
        node_id: 'BOT_node_9001',
        login: 'gongshu-ai[bot]',
        type: 'Bot',
      });
    }
    if (url.pathname === '/app/installations/88001') {
      return json(200, {
        id: 88001,
        app_id: 7001,
        app_slug: 'gongshu-ai',
        suspended_at: null,
        repository_selection: 'selected',
        account: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
    }
    if (url.pathname === '/app/installations/88001/access_tokens') {
      return json(201, {
        token: `ghs_${randomBytes(12).toString('hex')}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        repository_selection: 'selected',
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        repositories: [
          {
            id: 5001,
            node_id: 'R_repo_5001',
            full_name: 'alice/quest',
            archived: false,
            disabled: false,
            owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
          },
        ],
      });
    }
    return json(404, { message: 'not_found' });
  };
}

test('compiled broker-host-entry subprocess rejects missing config and untrusted prerequisites without binding sockets', { skip: process.platform !== 'linux' }, async () => {
  assert.equal(existsSync(DIST_ENTRY_PATH), true, 'dist/credential-broker/host/broker-host-entry.js must be built');

  // 1. Missing required config
  const emptyRes = await runCompiledEntryOnce([]);
  assert.equal(emptyRes.exitCode, 2);
  const emptyJson = JSON.parse(emptyRes.stdout.trim()) as { ready: boolean; reason: string };
  assert.equal(emptyJson.ready, false);
  assert.equal(emptyJson.reason, 'missing_required_config');

  // 2. Untrusted/incomplete prerequisites (only auth socket + helper binary + generic node parent)
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);
  const dir = makeTemp0700Dir('quest-entry-reject-');
  const authSocket = path.join(dir, 'auth.sock');

  try {
    const partialRes = await runCompiledEntryOnce([
      '--auth-socket', authSocket,
      '--helper-bin', compiled.binaryPath,
      '--expected-broker-uid', '998',
      '--trusted-client-uid', '998', // same as broker UID -> forbidden
      '--trusted-client-exe', compiled.binaryPath,
      '--trusted-parent-exe', '/usr/bin/node', // generic interpreter -> forbidden
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', dir,
      '--human-verify-backend', 'disabled',
    ]);
    assert.equal(partialRes.exitCode, 2);
    const partialJson = JSON.parse(partialRes.stdout.trim()) as {
      ready: boolean;
      reason: string;
      blockingIssues: string[];
    };
    assert.equal(partialJson.ready, false);
    assert.equal(partialJson.reason, 'untrusted_or_incomplete_prerequisites');
    assert.ok(partialJson.blockingIssues.includes('trusted_client_uids:broker_uid_matches_trusted_client_uid'));
    assert.ok(partialJson.blockingIssues.includes('trusted_parent_exe_paths:generic_interpreter_parent_exe_forbidden'));
    assert.ok(partialJson.blockingIssues.includes('human_verify_backend:human_verification_backend_disabled'));
    assert.ok(partialJson.blockingIssues.includes('same_uid_agent_policy:same_uid_agent_isolation_unverified'));
    assert.equal(existsSync(authSocket), false);

    // 3. Codex review regression: chmod 0777 temp canary helper/loginctl/pkcheck + mismatched expectedBrokerUid
    //    MUST be rejected BEFORE reading masterKeyFile, spawning helper, or opening any socket.
    const canaryMarker = path.join(dir, 'helper-was-spawned.marker');
    const fakeHelper = path.join(dir, 'fake-helper');
    const fakeLoginctl = path.join(dir, 'fake-loginctl');
    const fakePkcheck = path.join(dir, 'fake-pkcheck');
    const fakeDesktop = path.join(dir, 'fake-desktop');
    const invalidMasterKey = path.join(dir, 'not-a-valid-key.key');
    writeFileSync(fakeHelper, `#!/bin/sh\necho spawned > ${JSON.stringify(canaryMarker)}\n`, { mode: 0o777 });
    chmodSync(fakeHelper, 0o777);
    writeFileSync(fakeLoginctl, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
    chmodSync(fakeLoginctl, 0o777);
    writeFileSync(fakePkcheck, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
    chmodSync(fakePkcheck, 0o777);
    writeFileSync(fakeDesktop, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
    chmodSync(fakeDesktop, 0o777);
    writeFileSync(invalidMasterKey, 'not-a-valid-32-byte-key', { mode: 0o644 });
    chmodSync(invalidMasterKey, 0o644);

    const currentUid = process.getuid!();
    const spoofRes = await runCompiledEntryOnce([
      '--auth-socket', authSocket,
      '--helper-bin', fakeHelper,
      '--expected-broker-uid', String(currentUid + 55),
      '--trusted-client-uid', String(currentUid + 56),
      '--trusted-client-exe', fakeHelper,
      '--trusted-parent-exe', fakeDesktop,
      '--loginctl-bin', fakeLoginctl,
      '--secret-dir', dir,
      '--master-key-file', invalidMasterKey,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', fakePkcheck,
      '--agents-separate-uid',
    ]);
    assert.equal(spoofRes.exitCode, 2);
    const spoofJson = JSON.parse(spoofRes.stdout.trim()) as {
      ready: boolean;
      reason: string;
      blockingIssues: string[];
    };
    assert.equal(spoofJson.ready, false);
    assert.equal(spoofJson.reason, 'untrusted_or_incomplete_prerequisites');
    assert.ok(spoofJson.blockingIssues.includes('broker_principal:current_uid_mismatch_expected_broker_uid'));
    assert.ok(spoofJson.blockingIssues.some((i) => i.startsWith('helper_binary:')));
    assert.ok(spoofJson.blockingIssues.some((i) => i.startsWith('loginctl_binary:')));
    assert.ok(spoofJson.blockingIssues.some((i) => i.startsWith('human_verify_binary:')));
    assert.ok(spoofJson.blockingIssues.some((i) => i.startsWith('master_key_file:')));
    assert.equal(existsSync(canaryMarker), false, 'untrusted helper MUST NEVER be spawned');
    assert.equal(existsSync(authSocket), false, 'no socket may be opened on rejection');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-Linux platforms stay conservatively unsupported in entrypoint and preflight', async () => {
  for (const platform of ['win32', 'darwin'] as const) {
    const lines: string[] = [];
    const res = await runBrokerHostEntry([], {
      platform,
      writeStdout: (line) => lines.push(line),
      registerSignals: false,
    });
    assert.equal(res.exitCode, 1);
    assert.deepEqual(JSON.parse(lines[0]!.trim()), { ready: false, reason: 'unsupported' });

    const preflight = runLinuxBrokerPreflightCheck(parseLinuxBrokerHostCliArgs([]), { platform });
    assert.equal(preflight.ok, false);
    assert.equal(preflight.platform, platform);
    assert.ok(preflight.blockingIssues.includes('platform:unsupported_platform'));
  }
});

test('Daemon projection evaluator strictly separates Daemon from Desktop and blocks generic node / same-UID spoofing', () => {
  assert.equal(isGenericInterpreterPath('/usr/bin/node'), true);
  assert.equal(isGenericInterpreterPath('/usr/local/bin/node22'), true);
  assert.equal(isGenericInterpreterPath('/usr/bin/python3.12'), true);
  assert.equal(isGenericInterpreterPath('/bin/bash'), true);
  assert.equal(isGenericInterpreterPath('/usr/lib/quest/quest-daemon'), false);

  const baseArgs = [
    '--auth-socket', '/run/quest-broker/auth.sock',
    '--bot-socket', '/run/quest-broker/bot.sock',
    '--helper-bin', '/usr/lib/quest/linux-peercred-helper',
    '--expected-broker-uid', '998',
    '--trusted-client-uid', '1000',
    '--trusted-client-exe', '/usr/lib/quest/linux-peercred-helper',
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', '/var/lib/quest-broker/secrets',
    '--master-key-file', '/run/credentials/quest-broker.service/master.key',
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
  ];

  // 1. Default (no Daemon flags) -> disabled
  const defaultEval = createLinuxDaemonProjectionPeerEvaluator(
    parseLinuxBrokerHostCliArgs(baseArgs),
    { platform: 'linux' },
  );
  assert.equal(defaultEval.enabled, false);
  assert.equal(
    defaultEval.evaluateProjectionPeer({
      selfCred: { pid: 100, uid: 998, gid: 998 },
      peerCred: { pid: 200, uid: 997, gid: 997, exe: '/usr/lib/quest/linux-peercred-helper' },
    }).allowed,
    false,
  );

  // 2. Generic /usr/bin/node -> MUST stay disabled
  const nodeEval = createLinuxDaemonProjectionPeerEvaluator(
    parseLinuxBrokerHostCliArgs([
      ...baseArgs,
      '--daemon-separate-uid',
      '--trusted-daemon-uid', '997',
      '--trusted-daemon-exe', '/usr/bin/node',
    ]),
    { platform: 'linux' },
  );
  assert.equal(nodeEval.enabled, false);
  assert.ok(nodeEval.issues.includes('generic_interpreter_daemon_exe_forbidden'));

  // 3. Daemon UID overlapping Desktop UID -> MUST stay disabled
  const sameDesktopUidEval = createLinuxDaemonProjectionPeerEvaluator(
    parseLinuxBrokerHostCliArgs([
      ...baseArgs,
      '--daemon-separate-uid',
      '--trusted-daemon-uid', '1000',
      '--trusted-daemon-exe', '/usr/lib/quest/quest-daemon',
    ]),
    { platform: 'linux' },
  );
  assert.equal(sameDesktopUidEval.enabled, false);
  assert.ok(sameDesktopUidEval.issues.includes('daemon_uid_overlaps_desktop_client_uid'));

  // 4. Separate Daemon UID + dedicated non-generic Daemon binary -> allows verified Daemon, rejects spoofed/traced/agent
  let parentExe = '/usr/lib/quest/quest-daemon';
  let parentTracerPid = 0;
  let cgroup = '0::/system.slice/quest-daemon.service\n';
  const procReader: ProcFileReader = {
    readFile(filePath: string): string | undefined {
      if (filePath === '/proc/200/stat') {
        return '200 (helper) S 150 150 150 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0';
      }
      if (filePath === '/proc/200/status') {
        return 'PPid:\t150\nTracerPid:\t0\nUid:\t997\t997\t997\t997\n';
      }
      if (filePath === '/proc/200/cgroup') {
        return cgroup;
      }
      if (filePath === '/proc/150/stat') {
        return '150 (quest-daemon) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10000 0 0';
      }
      if (filePath === '/proc/150/status') {
        return `PPid:\t1\nTracerPid:\t${parentTracerPid}\nUid:\t997\t997\t997\t997\n`;
      }
      return undefined;
    },
    readLink(filePath: string): string | undefined {
      if (filePath === '/proc/200/exe') return '/usr/lib/quest/linux-peercred-helper';
      if (filePath === '/proc/150/exe') return parentExe;
      return undefined;
    },
  };

  const verifiedEval = createLinuxDaemonProjectionPeerEvaluator(
    parseLinuxBrokerHostCliArgs([
      ...baseArgs,
      '--daemon-separate-uid',
      '--trusted-daemon-uid', '997',
      '--trusted-daemon-exe', '/usr/lib/quest/quest-daemon',
    ]),
    {
      platform: 'linux',
      procReader,
      statSecretStoreDir: () => ({
        isDirectory: true,
        isSymbolicLink: false,
        mode: 0o040700,
        uid: 998,
      }),
    },
  );
  assert.equal(verifiedEval.enabled, true);

  const okDecision = verifiedEval.evaluateProjectionPeer({
    selfCred: { pid: 100, uid: 998, gid: 998 },
    peerCred: { pid: 200, uid: 997, gid: 997, exe: '/usr/lib/quest/linux-peercred-helper' },
  });
  assert.deepEqual(okDecision, { allowed: true, reason: 'ok', humanVerified: false });

  // Desktop UID must NOT pass Daemon projection evaluator
  assert.equal(
    verifiedEval.evaluateProjectionPeer({
      selfCred: { pid: 100, uid: 998, gid: 998 },
      peerCred: { pid: 200, uid: 1000, gid: 1000, exe: '/usr/lib/quest/linux-peercred-helper' },
    }).allowed,
    false,
  );

  // Generic node parent must be rejected
  parentExe = '/usr/bin/node';
  assert.equal(
    verifiedEval.evaluateProjectionPeer({
      selfCred: { pid: 100, uid: 998, gid: 998 },
      peerCred: { pid: 200, uid: 997, gid: 997, exe: '/usr/lib/quest/linux-peercred-helper' },
    }).allowed,
    false,
  );

  // Traced Daemon parent must be rejected
  parentExe = '/usr/lib/quest/quest-daemon';
  parentTracerPid = 9999;
  assert.equal(
    verifiedEval.evaluateProjectionPeer({
      selfCred: { pid: 100, uid: 998, gid: 998 },
      peerCred: { pid: 200, uid: 997, gid: 997, exe: '/usr/lib/quest/linux-peercred-helper' },
    }).allowed,
    false,
  );

  // Forbidden Agent cgroup must be rejected
  parentTracerPid = 0;
  cgroup = '0::/user.slice/quest-agent-worker.scope\n';
  assert.equal(
    verifiedEval.evaluateProjectionPeer({
      selfCred: { pid: 100, uid: 998, gid: 998 },
      peerCred: { pid: 200, uid: 997, gid: 997, exe: '/usr/lib/quest/linux-peercred-helper' },
    }).allowed,
    false,
  );
});

test('read-only preflight and formal startup share identical security rules: non-root UID, root-owned path chains, key/store modes, and zero-side-effect rejection', async () => {
  const config: LinuxBrokerHostCliConfig = parseLinuxBrokerHostCliArgs([
    '--auth-socket', '/run/quest-broker/auth.sock',
    '--bot-socket', '/run/quest-broker/bot.sock',
    '--change-socket', '/run/quest-broker/change.sock',
    '--helper-bin', '/usr/lib/quest/linux-peercred-helper',
    '--expected-broker-uid', '998',
    '--trusted-client-uid', '1000',
    '--trusted-client-exe', '/usr/lib/quest/linux-peercred-helper',
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--trusted-daemon-uid', '997',
    '--trusted-daemon-exe', '/usr/lib/quest/quest-daemon',
    '--daemon-separate-uid',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', '/var/lib/quest-broker/secrets',
    '--master-key-file', '/run/credentials/quest-broker.service/master.key',
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
    '--client-config-path', '/etc/quest/broker-client.json',
    '--preflight',
  ]);

  const goodClientJson = JSON.stringify({
    version: 1,
    brokerUid: 998,
    helperBinaryPath: '/usr/lib/quest/linux-peercred-helper',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
    changeSocketPath: '/run/quest-broker/change.sock',
  });

  const baseDeps = createSyntheticTrustedSecurityDeps({
    brokerUid: 998,
    rootOwnedExecutables: [
      '/usr/lib/quest/linux-peercred-helper',
      '/usr/lib/quest/quest-desktop',
      '/usr/lib/quest/quest-daemon',
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
    ],
    brokerOwned0700Dirs: ['/var/lib/quest-broker/secrets'],
    brokerOwned0600Files: ['/run/credentials/quest-broker.service/master.key'],
    socketParentDirs: ['/run/quest-broker'],
    rootOwnedClientConfigs: { '/etc/quest/broker-client.json': goodClientJson },
  });

  const assertSameVerdict = (deps: LinuxBrokerSecurityCheckDeps) => {
    const preflight = runLinuxBrokerPreflightCheck(config, deps);
    const startup = evaluateLinuxBrokerHostStartupPrerequisites(config, deps);
    assert.equal(preflight.ok, startup.ok);
    assert.deepEqual(preflight.blockingIssues, startup.blockingIssues);
    return { preflight, startup };
  };

  // Positive control: both preflight and startup pass
  const { preflight: passReport } = assertSameVerdict(baseDeps);
  assert.equal(passReport.ok, true);
  assert.deepEqual(passReport.blockingIssues, []);

  // Negative 1: running as root (currentUid === 0) MUST fail
  const rootRun = assertSameVerdict({ ...baseDeps, currentUid: 0 });
  assert.equal(rootRun.preflight.ok, false);
  assert.ok(rootRun.preflight.blockingIssues.includes('broker_principal:broker_running_as_root_forbidden'));

  // Negative 2: currentUid !== expectedBrokerUid MUST fail
  const wrongUid = assertSameVerdict({ ...baseDeps, currentUid: 1000 });
  assert.equal(wrongUid.preflight.ok, false);
  assert.ok(wrongUid.preflight.blockingIssues.includes('broker_principal:current_uid_mismatch_expected_broker_uid'));

  // Negative 3: chmod 0777 helper binary MUST fail
  const worldWritableHelper = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/usr/lib/quest/linux-peercred-helper'
        ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100777, uid: 0 }
        : baseDeps.statPath!(p),
  });
  assert.equal(worldWritableHelper.preflight.ok, false);
  assert.ok(worldWritableHelper.preflight.blockingIssues.includes('helper_binary:group_or_world_writable'));

  // Negative 4: non-root owned helper binary MUST fail
  const nonRootHelper = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/usr/lib/quest/linux-peercred-helper'
        ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 1000 }
        : baseDeps.statPath!(p),
  });
  assert.equal(nonRootHelper.preflight.ok, false);
  assert.ok(nonRootHelper.preflight.blockingIssues.includes('helper_binary:not_owned_by_root'));

  // Negative 5: group/world-writable ancestor directory in path chain (/usr/lib/quest) MUST fail
  const writableAncestor = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/usr/lib/quest'
        ? { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040775, uid: 0 }
        : baseDeps.statPath!(p),
  });
  assert.equal(writableAncestor.preflight.ok, false);
  assert.ok(writableAncestor.preflight.blockingIssues.includes('helper_binary:path_chain_ancestor_group_or_world_writable'));
  assert.equal(
    verifyLinuxTrustedPathChain('/usr/lib/quest/linux-peercred-helper', {
      statPath: (p) =>
        p === '/usr/lib/quest'
          ? { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040755, uid: 1000 }
          : baseDeps.statPath!(p),
      allowedOwnerUids: new Set([0]),
    }).ok,
    false,
  );

  // Negative 6: symlink ancestor directory in path chain MUST fail
  const symlinkAncestor = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/usr/lib/quest'
        ? { isFile: false, isDirectory: true, isSymbolicLink: true, mode: 0o120777, uid: 0 }
        : baseDeps.statPath!(p),
  });
  assert.equal(symlinkAncestor.preflight.ok, false);
  assert.ok(symlinkAncestor.preflight.blockingIssues.includes('helper_binary:path_chain_ancestor_symlink_or_not_dir'));

  // Negative 7: permissive secretStoreDir (0755) or masterKeyFile (0644) MUST fail
  const permissiveSecrets = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/var/lib/quest-broker/secrets'
        ? { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040755, uid: 998 }
        : p === '/run/credentials/quest-broker.service/master.key'
          ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100644, uid: 998 }
          : baseDeps.statPath!(p),
  });
  assert.equal(permissiveSecrets.preflight.ok, false);
  assert.ok(permissiveSecrets.preflight.blockingIssues.includes('secret_store_dir:permissions_not_0700'));
  assert.ok(permissiveSecrets.preflight.blockingIssues.includes('master_key_file:permissions_not_0400_or_0600'));

  // Negative 7b (M1): 0000 secretStoreDir / 0000 masterKeyFile / 0700 executable masterKeyFile MUST fail
  const zeroModeSecrets = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/var/lib/quest-broker/secrets'
        ? { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040000, uid: 998 }
        : p === '/run/credentials/quest-broker.service/master.key'
          ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100000, uid: 998 }
          : baseDeps.statPath!(p),
  });
  assert.equal(zeroModeSecrets.preflight.ok, false);
  assert.ok(zeroModeSecrets.preflight.blockingIssues.includes('secret_store_dir:permissions_not_0700'));
  assert.ok(zeroModeSecrets.preflight.blockingIssues.includes('master_key_file:permissions_not_0400_or_0600'));

  const execMasterKey = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/run/credentials/quest-broker.service/master.key'
        ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100700, uid: 998 }
        : baseDeps.statPath!(p),
  });
  assert.equal(execMasterKey.preflight.ok, false);
  assert.ok(execMasterKey.preflight.blockingIssues.includes('master_key_file:permissions_not_0400_or_0600'));

  // Positive 7c (M1): systemd LoadCredential read-only 0400 masterKeyFile MUST pass
  const readonlySystemdKey = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/run/credentials/quest-broker.service/master.key'
        ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100400, uid: 998 }
        : baseDeps.statPath!(p),
  });
  assert.equal(readonlySystemdKey.preflight.ok, true);
  assert.deepEqual(readonlySystemdKey.preflight.blockingIssues, []);

  // Negative 8: tampered client config (non-root owner) MUST fail
  const tamperedReport = assertSameVerdict({
    ...baseDeps,
    statPath: (p) =>
      p === '/etc/quest/broker-client.json'
        ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100644, uid: 1000 }
        : baseDeps.statPath!(p),
  });
  assert.equal(tamperedReport.preflight.ok, false);
  assert.ok(tamperedReport.preflight.blockingIssues.includes('client_config:not_owned_by_root'));

  // Negative 9: startStandaloneLinuxBrokerService rejects BEFORE invoking factories, reading keys, or opening sockets
  let factoryCalled = false;
  await assert.rejects(
    () =>
      startStandaloneLinuxBrokerService(config, {
        securityDeps: { ...baseDeps, currentUid: 1000 },
        botHostDependenciesFactory: () => {
          factoryCalled = true;
          return undefined;
        },
      }),
    /linux_broker_startup_rejected:untrusted_or_incomplete_prerequisites/,
  );
  assert.equal(factoryCalled, false);

  // Compiled entrypoint subprocess `--preflight` with missing config exits 2 and writes no files
  if (process.platform === 'linux') {
    const preflightRes = await runCompiledEntryOnce(['--preflight']);
    assert.equal(preflightRes.exitCode, 2);
    const parsed = JSON.parse(preflightRes.stdout.trim()) as { preflight: boolean; ok: boolean };
    assert.equal(parsed.preflight, true);
    assert.equal(parsed.ok, false);
  }
});

test('missing B/D factories stay disabled (no fake success) and partial startup rolls back already-started sockets', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = makeTemp0700Dir('quest-standalone-rollback-');
  const secretDir = makeTemp0700Dir('quest-standalone-secrets-');
  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const authSocket = path.join(dir, 'auth.sock');
  const botSocket = path.join(dir, 'bot.sock');
  const changeSocket = path.join(dir, 'change.sock');
  const brokerUid = process.getuid!();

  const config = parseLinuxBrokerHostCliArgs([
    '--auth-socket', authSocket,
    '--bot-socket', botSocket,
    '--change-socket', changeSocket,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(brokerUid),
    '--trusted-client-uid', String(brokerUid + 1),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', secretDir,
    '--master-key-file', masterKeyFile,
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
  ]);

  const securityDeps = createSyntheticTrustedSecurityDeps({
    brokerUid,
    rootOwnedExecutables: [
      compiled.binaryPath,
      '/usr/lib/quest/quest-desktop',
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
    ],
    brokerOwned0700Dirs: [secretDir],
    brokerOwned0600Files: [masterKeyFile],
    socketParentDirs: [dir],
  });

  try {
    // 1. Without B/D factories, Auth starts while Bot and Change remain disabled (sockets NOT created)
    const noFactoriesService = await startStandaloneLinuxBrokerService(config, { securityDeps });
    try {
      assert.equal(existsSync(authSocket), true);
      assert.equal(existsSync(botSocket), false);
      assert.equal(existsSync(changeSocket), false);
      assert.deepEqual(noFactoriesService.readiness.botHost, {
        enabled: false,
        reason: 'missing_bot_pem_staging_dir',
      });
      assert.deepEqual(noFactoriesService.readiness.daemonProjection, {
        enabled: false,
        reason: 'bot_host_disabled',
      });
      assert.deepEqual(noFactoriesService.readiness.changeHost, {
        enabled: false,
        reason: 'missing_decision_socket_path',
      });
    } finally {
      await noFactoriesService.close();
    }
    assert.equal(existsSync(authSocket), false);

    // 2. Partial startup rollback: Auth + Bot start, then Change factory throws -> Auth & Bot MUST be rolled back
    let botClosedDuringRollback = false;
    await assert.rejects(
      () =>
        startStandaloneLinuxBrokerService(config, {
          securityDeps,
          botHostDependenciesFactory: () => ({
            http: createSyntheticBotHttp(),
          }),
          changeHostFactory: async ({ botHost }) => {
            assert.equal(existsSync(authSocket), true);
            assert.equal(existsSync(botSocket), true);
            assert.ok(botHost);
            const origClose = botHost.close.bind(botHost);
            botHost.close = async () => {
              botClosedDuringRollback = true;
              await origClose();
            };
            throw new Error('simulated_change_host_bind_failure');
          },
        }),
      /simulated_change_host_bind_failure/,
    );
    assert.equal(botClosedDuringRollback, true);
    assert.equal(existsSync(authSocket), false);
    assert.equal(existsSync(botSocket), false);
    assert.equal(existsSync(changeSocket), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
  }
});

test('standalone compiled broker-host-entry subprocess success path with isolated synthetic dependencies: auth + bot + Daemon read-only projection + SIGTERM cleanup', { skip: process.platform !== 'linux' }, async () => {
  assert.equal(existsSync(DIST_ENTRY_PATH), true);
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = makeTemp0700Dir('quest-entry-e2e-');
  const secretDir = makeTemp0700Dir('quest-entry-secrets-');
  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const authSocket = path.join(dir, 'auth.sock');
  const botSocket = path.join(dir, 'bot.sock');
  const changeSocket = path.join(dir, 'change.sock');
  const brokerUid = process.getuid!();
  const desktopUid = brokerUid + 1;
  const daemonUid = brokerUid + 2;

  // Generate an ephemeral synthetic RSA keypair for the isolated Bot binding (never a real credential).
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pemText = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const pemPath = path.join(dir, 'synthetic-app.pem');
  writeFileSync(pemPath, pemText, { mode: 0o600 });

  // Subprocess harness that imports the REAL compiled `broker-host-entry.js` and injects
  // only isolated synthetic OS/B/D dependencies in a separate OS child process.
  const harnessPath = path.join(dir, 'entry-harness.mjs');
  const entryUrl = pathToFileURL(DIST_ENTRY_PATH).href;
  const githubAppsUrl = pathToFileURL(
    path.resolve(HOST_DIR, '../../../dist/credential-broker/github-apps/index.js'),
  ).href;

  writeFileSync(
    harnessPath,
    `
import { readFileSync } from 'node:fs';
import { runBrokerHostEntry } from ${JSON.stringify(entryUrl)};
import { createTrustedPemImportFromBytes, GitHubAppsCredentialService } from ${JSON.stringify(githubAppsUrl)};

const helperBin = ${JSON.stringify(compiled.binaryPath)};
const pemBytes = readFileSync(${JSON.stringify(pemPath)});
const brokerUid = ${brokerUid};
const desktopUid = ${desktopUid};
const daemonUid = ${daemonUid};

const syntheticHttp = async (req) => {
  const url = new URL(req.url);
  const json = (status, body) => ({ status, redirected: false, async json() { return body; } });
  if (url.pathname === '/app') {
    return json(200, {
      id: 7001, node_id: 'APP_node_7001', client_id: 'Iv1.7001gongshu',
      slug: 'gongshu-ai', name: 'Gongshu AI',
      owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });
  }
  if (url.pathname === '/users/gongshu-ai%5Bbot%5D') {
    return json(200, { id: 9001, node_id: 'BOT_node_9001', login: 'gongshu-ai[bot]', type: 'Bot' });
  }
  if (url.pathname === '/app/installations/88001') {
    return json(200, {
      id: 88001, app_id: 7001, app_slug: 'gongshu-ai', suspended_at: null,
      repository_selection: 'selected',
      account: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });
  }
  if (url.pathname === '/app/installations/88001/access_tokens') {
    return json(201, {
      token: 'ghs_synthetic_subprocess_token_001',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      repository_selection: 'selected',
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      repositories: [{
        id: 5001, node_id: 'R_repo_5001', full_name: 'alice/quest', archived: false, disabled: false,
        owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
      }],
    });
  }
  return json(404, { message: 'not_found' });
};

const appsService = new GitHubAppsCredentialService({
  isolation: { platform: 'linux', mechanism: 'broker-process-verified', verified: true, detail: 'subprocess-acceptance' },
  http: syntheticHttp,
});
await appsService.importAndBind({
  profileId: 'gongshu',
  role: 'executor',
  pemSource: createTrustedPemImportFromBytes(pemBytes, { sourceKind: 'host-file-dialog' }),
  target: {
    expectedAppId: 7001,
    expectedClientId: 'Iv1.7001gongshu',
    installationId: 88001,
    repositories: [{ fullName: 'alice/quest' }],
  },
});

const procReader = {
  readFile(filePath) {
    if (filePath.endsWith('/stat')) {
      return '2000 (helper) S 1500 1500 1500 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555666 0 0';
    }
    if (filePath === '/proc/1500/status') {
      return 'PPid:\\t1\\nTracerPid:\\t0\\nUid:\\t' + daemonUid + '\\t' + daemonUid + '\\t' + daemonUid + '\\t' + daemonUid + '\\n';
    }
    if (filePath.endsWith('/status')) {
      return 'PPid:\\t1500\\nTracerPid:\\t0\\nUid:\\t' + daemonUid + '\\t' + daemonUid + '\\t' + daemonUid + '\\t' + daemonUid + '\\n';
    }
    if (filePath.endsWith('/cgroup')) {
      return '0::/system.slice/quest-daemon.service\\n';
    }
    return undefined;
  },
  readLink(filePath) {
    if (filePath === '/proc/1500/exe') return '/usr/lib/quest/quest-daemon';
    if (filePath.endsWith('/exe')) return helperBin;
    return undefined;
  },
};

const result = await runBrokerHostEntry(process.argv.slice(2), {
  serviceOptions: {
    securityDeps: {
      platform: 'linux',
      currentUid: brokerUid,
      statPath(targetPath) {
        const rootFiles = new Set([
          helperBin,
          '/usr/lib/quest/quest-desktop',
          '/usr/lib/quest/quest-daemon',
          '/usr/bin/loginctl',
          '/usr/bin/pkcheck',
        ]);
        if (rootFiles.has(targetPath)) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 };
        }
        if (targetPath === ${JSON.stringify(secretDir)}) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid };
        }
        if (targetPath === ${JSON.stringify(masterKeyFile)}) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100600, uid: brokerUid };
        }
        if (targetPath === ${JSON.stringify(dir)}) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040750, uid: brokerUid };
        }
        return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040755, uid: 0 };
      },
      isExecutable(targetPath) {
        return new Set([
          helperBin,
          '/usr/lib/quest/quest-desktop',
          '/usr/lib/quest/quest-daemon',
          '/usr/bin/loginctl',
          '/usr/bin/pkcheck',
        ]).has(targetPath);
      },
    },
    runtimeOverrides: {
      procReader,
      statSecretStoreDir: () => ({ isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid }),
    },
    botHostDependenciesFactory: () => ({
      http: syntheticHttp,
      appsService,
    }),
    changeHostFactory: ({ socketPath }) => ({
      socketPath,
      async close() {},
    }),
  },
});
if (result.exitCode !== 0) {
  process.exit(result.exitCode);
}
`,
    'utf8',
  );

  const child = spawn(
    process.execPath,
    [
      harnessPath,
      '--auth-socket', authSocket,
      '--bot-socket', botSocket,
      '--change-socket', changeSocket,
      '--helper-bin', compiled.binaryPath,
      '--expected-broker-uid', String(brokerUid),
      '--trusted-client-uid', String(desktopUid),
      '--trusted-client-exe', compiled.binaryPath,
      '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
      '--trusted-daemon-uid', String(daemonUid),
      '--trusted-daemon-exe', '/usr/lib/quest/quest-daemon',
      '--daemon-separate-uid',
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', secretDir,
      '--master-key-file', masterKeyFile,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const rl = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  try {
    const readyLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`entry_timeout:${stderr}`)), 8_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`entry_exited_early:${String(code)}:${stderr}`));
      });
      rl.once('line', (line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });

    const ready = JSON.parse(readyLine) as {
      ready: boolean;
      platform: string;
      pid: number;
      serverPid: number;
      botServerPid: number | null;
      readiness: {
        botHost: { enabled: boolean; reason: string };
        daemonProjection: { enabled: boolean; reason: string };
        changeHost: { enabled: boolean; reason: string };
      };
    };
    assert.equal(ready.ready, true);
    assert.equal(ready.platform, 'linux');
    assert.equal(ready.pid, child.pid);
    assert.ok(ready.botServerPid && ready.botServerPid > 0);
    assert.deepEqual(ready.readiness.botHost, { enabled: true, reason: 'ok' });
    assert.deepEqual(ready.readiness.daemonProjection, { enabled: true, reason: 'ok' });
    assert.deepEqual(ready.readiness.changeHost, { enabled: true, reason: 'ok' });

    // Real same-UID caller against Bot socket MUST be rejected on both desktop get_status and Daemon projection
    const sameUidStatus = await sendLinuxPeerCredRequest({
      socketPath: botSocket,
      payload: serializeBotBrokerIpcMessage({ version: 1, method: 'github_bot.get_status' }),
      forbidSameUid: false,
      helperBinaryPath: compiled.binaryPath,
    });
    assert.equal(sameUidStatus.ok, true);
    const parsedStatus = parseBotBrokerIpcResponse(sameUidStatus.response!);
    assert.ok(parsedStatus && !parsedStatus.ok);
    assert.equal(parsedStatus.code, 'isolation_unverified');

    const sameUidProjection = createCrossProcessBotIdentitySource({
      platform: 'linux',
      linux: {
        socketPath: botSocket,
        helperBinaryPath: compiled.binaryPath,
        forbidSameUid: false,
      },
    });
    assert.equal(await sameUidProjection.getBindingRefForProfile?.('gongshu'), undefined);

    // Send SIGTERM and verify clean shutdown + socket cleanup
    child.kill('SIGTERM');
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
    assert.equal(exitCode, 0);
    assert.equal(existsSync(authSocket), false);
    assert.equal(existsSync(botSocket), false);
  } finally {
    rl.close();
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
  }
});

test('standalone service unified revokeSession invalidates both Auth and Bot sessions and enforces Daemon read-only projection separation', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = makeTemp0700Dir('quest-standalone-sep-');
  const secretDir = makeTemp0700Dir('quest-standalone-sep-secrets-');
  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const authSocket = path.join(dir, 'auth.sock');
  const botSocket = path.join(dir, 'bot.sock');
  const changeSocket = path.join(dir, 'change.sock');
  const brokerUid = process.getuid!();
  const desktopUid = brokerUid + 1;
  const daemonUid = brokerUid + 2;

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pemBytes = Buffer.from(privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), 'utf8');
  const syntheticHttp = createSyntheticBotHttp();
  const appsService = new GitHubAppsCredentialService({
    isolation: {
      platform: 'linux',
      mechanism: 'broker-process-verified',
      verified: true,
      detail: 'standalone-separation-test',
    },
    http: syntheticHttp,
  });
  await appsService.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(pemBytes, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 7001,
      expectedClientId: 'Iv1.7001gongshu',
      installationId: 88001,
      repositories: [{ fullName: 'alice/quest' }],
    },
  });

  const config = parseLinuxBrokerHostCliArgs([
    '--auth-socket', authSocket,
    '--bot-socket', botSocket,
    '--change-socket', changeSocket,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(brokerUid),
    '--trusted-client-uid', String(desktopUid),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--trusted-daemon-uid', String(daemonUid),
    '--trusted-daemon-exe', '/usr/lib/quest/quest-daemon',
    '--daemon-separate-uid',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', secretDir,
    '--master-key-file', masterKeyFile,
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
  ]);

  const procReader: ProcFileReader = {
    readFile(filePath: string): string | undefined {
      if (filePath.endsWith('/stat')) {
        return '2000 (helper) S 1500 1500 1500 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555666 0 0';
      }
      if (filePath === '/proc/1500/status') {
        return `PPid:\t1\nTracerPid:\t0\nUid:\t${daemonUid}\t${daemonUid}\t${daemonUid}\t${daemonUid}\n`;
      }
      if (filePath.endsWith('/status')) {
        return `PPid:\t1500\nTracerPid:\t0\nUid:\t${daemonUid}\t${daemonUid}\t${daemonUid}\t${daemonUid}\n`;
      }
      if (filePath.endsWith('/cgroup')) {
        return '0::/system.slice/quest-daemon.service\n';
      }
      return undefined;
    },
    readLink(filePath: string): string | undefined {
      if (filePath === '/proc/1500/exe') return '/usr/lib/quest/quest-daemon';
      if (filePath.endsWith('/exe')) return compiled.binaryPath;
      return undefined;
    },
  };

  const securityDeps = createSyntheticTrustedSecurityDeps({
    brokerUid,
    rootOwnedExecutables: [
      compiled.binaryPath,
      '/usr/lib/quest/quest-desktop',
      '/usr/lib/quest/quest-daemon',
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
    ],
    brokerOwned0700Dirs: [secretDir],
    brokerOwned0600Files: [masterKeyFile],
    socketParentDirs: [dir],
  });

  let changeRevokedSession: string | undefined;
  const service = await startStandaloneLinuxBrokerService(config, {
    securityDeps,
    runtimeOverrides: {
      procReader,
      statSecretStoreDir: () => ({
        isDirectory: true,
        isSymbolicLink: false,
        mode: 0o040700,
        uid: brokerUid,
      }),
    },
    botHostDependenciesFactory: () => ({
      http: syntheticHttp,
      appsService,
    }),
    changeHostFactory: ({ socketPath }) => ({
      socketPath,
      revokeSession(sessionId: string) {
        changeRevokedSession = sessionId;
      },
      async close() {},
    }),
  });

  try {
    assert.equal(service.readiness.botHost.enabled, true);
    assert.equal(service.readiness.daemonProjection.enabled, true);
    assert.ok(service.botHost);

    // Verified Daemon projection evaluator allows non-secret binding ref (humanVerified: false)
    const daemonEval = createLinuxDaemonProjectionPeerEvaluator(config, {
      platform: 'linux',
      procReader,
      statSecretStoreDir: () => ({
        isDirectory: true,
        isSymbolicLink: false,
        mode: 0o040700,
        uid: brokerUid,
      }),
    });
    const daemonDecision = daemonEval.evaluateProjectionPeer({
      selfCred: { pid: process.pid, uid: brokerUid, gid: brokerUid },
      peerCred: { pid: 2000, uid: daemonUid, gid: daemonUid, exe: compiled.binaryPath },
    });
    assert.deepEqual(daemonDecision, { allowed: true, reason: 'ok', humanVerified: false });

    // Non-secret projection ref exists on Bot host without exposing private keys
    const bindingRef = service.botHost.getBindingRefForProfile('gongshu');
    assert.ok(bindingRef);
    assert.equal(bindingRef.commitIdentity.botLogin, 'gongshu-ai[bot]');
    assert.equal(JSON.stringify(bindingRef).includes('BEGIN RSA PRIVATE KEY'), false);

    // Unified session revocation propagates to all subhosts cleanly
    service.revokeSession('linux:session-2:1001:2000');
    assert.equal(changeRevokedSession, 'linux:session-2:1001:2000');
  } finally {
    await service.close();
    // Idempotent second close must not throw
    await service.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
  }
});

test('A+B standalone integration: default disabled Bot HTTP, strict staging-only PEM import, encrypted restart recovery, key rotation, and unbind', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = makeTemp0700Dir('quest-ab-lifecycle-');
  const secretDir = makeTemp0700Dir('quest-ab-secrets-');
  const stagingDir = makeTemp0700Dir('quest-ab-staging-');
  const outsideDir = makeTemp0700Dir('quest-ab-outside-');
  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const authSocket = path.join(dir, 'auth.sock');
  const botSocket = path.join(dir, 'bot.sock');
  const brokerUid = process.getuid!();
  const desktopUid = brokerUid + 1;

  // Verify Bot HTTP switch is independent and default OFF even when personal --enable-github-transport is ON
  const defaultOffConfig = parseLinuxBrokerHostCliArgs([
    '--auth-socket', authSocket,
    '--bot-socket', botSocket,
    '--bot-pem-staging-dir', stagingDir,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(brokerUid),
    '--trusted-client-uid', String(desktopUid),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', secretDir,
    '--master-key-file', masterKeyFile,
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
    '--enable-github-transport',
  ]);
  assert.equal(defaultOffConfig.enableGitHubTransport, true);
  assert.equal(defaultOffConfig.enableGitHubBotTransport, false);

  const securityDeps = createSyntheticTrustedSecurityDeps({
    brokerUid,
    rootOwnedExecutables: [
      compiled.binaryPath,
      '/usr/lib/quest/quest-desktop',
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
    ],
    brokerOwned0700Dirs: [secretDir, stagingDir],
    brokerOwned0600Files: [masterKeyFile],
    socketParentDirs: [dir],
  });

  // Staging dir overlapping/nesting with secretStoreDir, masterKeyFile, or socket dirs MUST be rejected
  const baseSecurityArgs = [
    '--auth-socket', authSocket,
    '--bot-socket', botSocket,
    '--helper-bin', compiled.binaryPath,
    '--expected-broker-uid', String(brokerUid),
    '--trusted-client-uid', String(desktopUid),
    '--trusted-client-exe', compiled.binaryPath,
    '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--secret-dir', secretDir,
    '--master-key-file', masterKeyFile,
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
  ];

  // 1) Equal to secretStoreDir
  const collidingCheck = evaluateLinuxBrokerHostStartupPrerequisites(
    parseLinuxBrokerHostCliArgs([...baseSecurityArgs, '--bot-pem-staging-dir', secretDir]),
    securityDeps,
  );
  assert.equal(collidingCheck.ok, false);
  assert.ok(collidingCheck.blockingIssues.includes('bot_pem_staging_dir:overlaps_or_nests_with_secret_store_dir'));

  // 2) Ancestor of secretStoreDir (B1 regression: staging is parent of staging/secrets)
  const nestedSecretDir = path.join(stagingDir, 'secrets');
  const ancestorStagingCheck = evaluateLinuxBrokerHostStartupPrerequisites(
    parseLinuxBrokerHostCliArgs([
      ...baseSecurityArgs.filter((a, idx, arr) => a !== '--secret-dir' && arr[idx - 1] !== '--secret-dir'),
      '--secret-dir', nestedSecretDir,
      '--bot-pem-staging-dir', stagingDir,
    ]),
    createSyntheticTrustedSecurityDeps({
      brokerUid,
      rootOwnedExecutables: [
        compiled.binaryPath,
        '/usr/lib/quest/quest-desktop',
        '/usr/bin/loginctl',
        '/usr/bin/pkcheck',
      ],
      brokerOwned0700Dirs: [stagingDir, nestedSecretDir],
      brokerOwned0600Files: [masterKeyFile],
      socketParentDirs: [dir],
    }),
  );
  assert.equal(ancestorStagingCheck.ok, false);
  assert.ok(ancestorStagingCheck.blockingIssues.includes('bot_pem_staging_dir:overlaps_or_nests_with_secret_store_dir'));

  // 3) Master key inside stagingDir
  const keyInStaging = path.join(stagingDir, 'master.key');
  const keyInStagingCheck = evaluateLinuxBrokerHostStartupPrerequisites(
    parseLinuxBrokerHostCliArgs([
      ...baseSecurityArgs.filter((a, idx, arr) => a !== '--master-key-file' && arr[idx - 1] !== '--master-key-file'),
      '--master-key-file', keyInStaging,
      '--bot-pem-staging-dir', stagingDir,
    ]),
    createSyntheticTrustedSecurityDeps({
      brokerUid,
      rootOwnedExecutables: [
        compiled.binaryPath,
        '/usr/lib/quest/quest-desktop',
        '/usr/bin/loginctl',
        '/usr/bin/pkcheck',
      ],
      brokerOwned0700Dirs: [secretDir, stagingDir],
      brokerOwned0600Files: [keyInStaging],
      socketParentDirs: [dir],
    }),
  );
  assert.equal(keyInStagingCheck.ok, false);
  assert.ok(keyInStagingCheck.blockingIssues.includes('bot_pem_staging_dir:master_key_file_inside_bot_pem_staging_dir'));

  // Synthetic fetch matching B's restricted-http GitHubAppsFetchLike
  let fetchCalls = 0;
  const botFetchImpl: GitHubAppsFetchLike = async (input) => {
    fetchCalls += 1;
    const url = new URL(input);
    const respond = (status: number, body: unknown) => ({
      status,
      redirected: false,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      async text() {
        return JSON.stringify(body);
      },
    });
    if (url.pathname === '/app') {
      return respond(200, {
        id: 7001,
        node_id: 'APP_node_7001',
        client_id: 'Iv1.7001gongshu',
        slug: 'gongshu-ai',
        name: 'Gongshu AI',
        owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
    }
    if (url.pathname === '/users/gongshu-ai%5Bbot%5D') {
      return respond(200, {
        id: 9001,
        node_id: 'BOT_node_9001',
        login: 'gongshu-ai[bot]',
        type: 'Bot',
      });
    }
    if (url.pathname === '/app/installations/88001') {
      return respond(200, {
        id: 88001,
        app_id: 7001,
        app_slug: 'gongshu-ai',
        suspended_at: null,
        repository_selection: 'selected',
        account: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
    }
    if (url.pathname === '/app/installations/88001/access_tokens') {
      return respond(201, {
        token: `ghs_${randomBytes(12).toString('hex')}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        repository_selection: 'selected',
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        repositories: [
          {
            id: 5001,
            node_id: 'R_repo_5001',
            full_name: 'alice/quest',
            archived: false,
            disabled: false,
            owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
          },
        ],
      });
    }
    return respond(404, { message: 'not_found' });
  };

  const makeDesktopProcAndRunner = () => {
    const procReader: ProcFileReader = {
      readFile(filePath: string): string | undefined {
        if (filePath.endsWith('/stat')) {
          return '2222 (helper) S 2000 2000 2000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777888 0 0';
        }
        if (filePath.endsWith('/status')) {
          return `PPid:\t2000\nTracerPid:\t0\nUid:\t${desktopUid}\t${desktopUid}\t${desktopUid}\t${desktopUid}\n`;
        }
        if (filePath.endsWith('/cgroup')) {
          return '0::/user.slice/user-1000.slice/session-2.scope\n';
        }
        if (filePath.endsWith('/loginuid')) {
          return `${desktopUid}\n`;
        }
        return undefined;
      },
      readLink(filePath: string): string | undefined {
        if (filePath === '/proc/2000/exe') return '/usr/lib/quest/quest-desktop';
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
            `User=${desktopUid}`,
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
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 127, stdout: '', stderr: '' };
    };
    return { procReader, commandRunner };
  };

  const sendBotRequest = async (payloadObj: Record<string, unknown>) => {
    const res = await sendLinuxPeerCredRequest({
      socketPath: botSocket,
      payload: serializeBotBrokerIpcMessage(payloadObj as Parameters<typeof serializeBotBrokerIpcMessage>[0]),
      forbidSameUid: false,
      helperBinaryPath: compiled.binaryPath,
    });
    assert.equal(res.ok, true);
    const parsed = parseBotBrokerIpcResponse(res.response!);
    assert.ok(parsed);
    return parsed;
  };

  const { privateKey: key1 } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem1 = key1.export({ type: 'pkcs1', format: 'pem' }).toString();
  const { privateKey: key2 } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem2 = key2.export({ type: 'pkcs1', format: 'pem' }).toString();

  const makeSyntheticVerifiedBotGate = (): BotIsolationGate => ({
    async verifyPeerForBotOperation(req) {
      return Object.freeze({
        allowed: true,
        decision: { allowed: true, reason: 'ok' as const, humanVerified: true },
        coreCheck: {
          allowed: true as const,
          platform: 'linux' as const,
          mode: 'os-isolated' as const,
          highRiskVerified: req.highRiskOperation !== undefined || req.tier === 'high_risk',
        },
        assessment: {
          riskLevel: 'mitigated' as const,
          trusted: true,
          requiresOsHumanVerification: false,
          findings: [],
          summary: 'synthetic',
        },
        attestation: {
          attested: true,
          session: {
            sessionId: 'linux:session-2:1000:2000',
            initiatorId: 'linux-uid:1000',
            desktopSessionId: '2',
            startTimeTicks: '777888',
            subjectPid: 2000,
            subjectStartTimeTicks: '777888',
          },
          assessment: {
            riskLevel: 'mitigated' as const,
            trusted: true,
            requiresOsHumanVerification: false,
            findings: [],
            summary: 'synthetic',
          },
        },
        invalidationEpoch: 0,
      });
    },
    async reverifyLiveSubjectForBotWrite() {
      return Object.freeze({ allowed: true, reason: 'ok' as const });
    },
    invalidateSession() {},
  });

  try {
    // 1. Default-disabled Bot HTTP: real bot-host IPC import_bind MUST fail with zero fetch calls
    const offService = await startStandaloneLinuxBrokerService(defaultOffConfig, {
      securityDeps,
      botIsolationGateOverride: makeSyntheticVerifiedBotGate(),
      runtimeOverrides: {
        ...makeDesktopProcAndRunner(),
        botFetchImpl,
        statSecretStoreDir: () => ({
          isDirectory: true,
          isSymbolicLink: false,
          mode: 0o040700,
          uid: brokerUid,
        }),
      },
    });
    try {
      assert.equal(offService.readiness.botHost.enabled, true);
      const stagedOffPem = path.join(stagingDir, 'github-app-7001.pem');
      writeFileSync(stagedOffPem, pem1, { mode: 0o600 });
      chmodSync(stagedOffPem, 0o600);

      const offResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: null,
          appId: 7001,
          clientId: 'Iv1.7001gongshu',
          installationId: 88001,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(offResp.ok, true);
      if (offResp.ok && offResp.method === 'github_bot.import_bind') {
        assert.notEqual(offResp.result.status, 'bound');
        if ('message' in offResp.result) {
          assert.match(offResp.result.message ?? '', /未启用|不可用|失败|受限/);
        }
      }
      assert.equal(fetchCalls, 0);
    } finally {
      await offService.close();
    }

    // 2. Full A+B lifecycle strictly via REAL bot-host Unix socket IPC -> pemImporter -> protected store -> restricted HTTP
    //    (ZERO direct appsService or createTrustedPemImportFromProtectedFile calls!)
    const validEnabledConfig = parseLinuxBrokerHostCliArgs([
      '--auth-socket', authSocket,
      '--bot-socket', botSocket,
      '--bot-pem-staging-dir', stagingDir,
      '--enable-github-bot-transport',
      '--github-bot-http-timeout-ms', '5000',
      '--helper-bin', compiled.binaryPath,
      '--expected-broker-uid', String(brokerUid),
      '--trusted-client-uid', String(desktopUid),
      '--trusted-client-exe', compiled.binaryPath,
      '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', secretDir,
      '--master-key-file', masterKeyFile,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
    ]);

    const startWiredService = () =>
      startStandaloneLinuxBrokerService(validEnabledConfig, {
        securityDeps,
        botIsolationGateOverride: makeSyntheticVerifiedBotGate(),
        runtimeOverrides: {
          ...makeDesktopProcAndRunner(),
          botFetchImpl,
          statSecretStoreDir: () => ({
            isDirectory: true,
            isSymbolicLink: false,
            mode: 0o040700,
            uid: brokerUid,
          }),
        },
      });

    // Run 1: Negative B1 misdeletion checks + arbitrary-path rejection + positive broker_staged import_bind via real bot-host IPC
    const svc1 = await startWiredService();
    let bindingId: string;
    try {
      assert.equal(svc1.readiness.botHost.enabled, true);

      // Verify get_status advertises production broker_staged_app_id mode
      const initStatus = await sendBotRequest({ version: 1, method: 'github_bot.get_status' });
      assert.equal(initStatus.ok, true);
      if (initStatus.ok && initStatus.method === 'github_bot.get_status') {
        assert.equal(initStatus.status.pemHandoffMode, 'broker_staged_app_id');
      }

      // 1a. Production broker MUST reject arbitrary hostSelectedPemPath (never downgrade) and NEVER delete files
      const outsidePem = path.join(outsideDir, 'arbitrary.pem');
      writeFileSync(outsidePem, pem1, { mode: 0o600 });
      chmodSync(outsidePem, 0o600);

      const nestedSubdir = path.join(stagingDir, 'secrets');
      mkdirSync(nestedSubdir, { mode: 0o700 });
      const nestedJson = path.join(nestedSubdir, 'mock.json');
      writeFileSync(nestedJson, '{"keep":true}', { mode: 0o600 });
      chmodSync(nestedJson, 0o600);

      const directJson = path.join(stagingDir, 'mock.json');
      writeFileSync(directJson, '{"keep":true}', { mode: 0o600 });
      chmodSync(directJson, 0o600);

      for (const badPath of [outsidePem, nestedJson, directJson]) {
        const badResp = await sendBotRequest({
          version: 1,
          method: 'github_bot.import_bind',
          payload: {
            profileId: 'gongshu',
            role: 'executor',
            hostSelectedPemPath: badPath,
            appId: 7001,
            clientId: 'Iv1.7001gongshu',
            installationId: 88001,
            repositories: ['alice/quest'],
          },
        });
        assert.equal(badResp.ok, true);
        if (badResp.ok && badResp.method === 'github_bot.import_bind') {
          assert.equal(badResp.result.status, 'rejected');
        }
        assert.equal(existsSync(badPath), true, `rejected file MUST NEVER be deleted: ${badPath}`);
      }

      // 1b. Missing github-app-7001.pem returns clear preparation guidance naming github-app-7001.pem
      const missingResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: null,
          appId: 7001,
          clientId: 'Iv1.7001gongshu',
          installationId: 88001,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(missingResp.ok, true);
      if (missingResp.ok && missingResp.method === 'github_bot.import_bind') {
        assert.equal(missingResp.result.status, 'rejected');
        if ('message' in missingResp.result) {
          assert.match(missingResp.result.message ?? '', /github-app-7001\.pem/);
        }
      }

      // 1c. Staged github-app-7001.pem with 0700 / 0400 / invalid non-PEM content MUST be rejected and NOT deleted
      const stagedPemPath = path.join(stagingDir, 'github-app-7001.pem');
      for (const [content, mode] of [
        [pem1, 0o700],
        [pem1, 0o400],
        ['{"not":"a pem"}', 0o600],
      ] as const) {
        writeFileSync(stagedPemPath, content, { mode });
        chmodSync(stagedPemPath, mode);
        const badStagedResp = await sendBotRequest({
          version: 1,
          method: 'github_bot.import_bind',
          payload: {
            profileId: 'gongshu',
            role: 'executor',
            pemSourceMode: 'broker_staged',
            expectedExistingBinding: null,
            appId: 7001,
            clientId: 'Iv1.7001gongshu',
            installationId: 88001,
            repositories: ['alice/quest'],
          },
        });
        assert.equal(badStagedResp.ok, true);
        if (badStagedResp.ok && badStagedResp.method === 'github_bot.import_bind') {
          assert.equal(badStagedResp.result.status, 'rejected');
        }
        assert.equal(existsSync(stagedPemPath), true, `invalid staged file (mode ${mode.toString(8)}) MUST NOT be deleted`);
        rmSync(stagedPemPath, { force: true });
      }
      assert.equal(fetchCalls, 0, 'rejected PEM imports must not trigger upstream HTTP');

      // 1d. Positive import_bind: strict 0600 github-app-7001.pem resolved by broker from appId=7001
      writeFileSync(stagedPemPath, pem1, { mode: 0o600 });
      chmodSync(stagedPemPath, 0o600);

      const bindResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: null,
          appId: 7001,
          clientId: 'Iv1.7001gongshu',
          installationId: 88001,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(bindResp.ok, true);
      assert.equal(bindResp.method, 'github_bot.import_bind');
      if (bindResp.ok && bindResp.method === 'github_bot.import_bind') {
        assert.equal(bindResp.result.status, 'bound');
        assert.ok(bindResp.result.binding);
        bindingId = bindResp.result.binding.bindingId;
        assert.equal(bindResp.result.binding.version, 1);
        assert.equal(bindResp.result.binding.commitIdentity.botLogin, 'gongshu-ai[bot]');
      }
      assert.equal(existsSync(stagedPemPath), false, 'valid staged github-app-7001.pem MUST be deleted after read');
      assert.equal(existsSync(outsidePem), true, 'original outside PEM file MUST be preserved');
      assert.equal(
        existsSync(path.join(secretDir, 'github-apps-bindings.enc.json')),
        true,
        'encrypted Bot store file must be isolated as github-apps-bindings.enc.json',
      );
      assert.equal(
        existsSync(path.join(secretDir, 'github-user-tokens.enc.json')),
        false,
        'personal user token store file must remain separate',
      );
      assert.ok(fetchCalls > 0);
    } finally {
      await svc1.close();
    }

    // Run 2: Restart recovery via real github_bot.get_status IPC + key rotation via broker_staged (server resolves appId=7001 from existing binding)
    const svc2 = await startWiredService();
    try {
      const statusResp = await sendBotRequest({ version: 1, method: 'github_bot.get_status' });
      assert.equal(statusResp.ok, true);
      if (statusResp.ok && statusResp.method === 'github_bot.get_status') {
        assert.equal(statusResp.status.state, 'ready');
        assert.equal(statusResp.status.bindings.length, 1);
        assert.equal(statusResp.status.bindings[0]!.bindingId, bindingId!);
        assert.equal(statusResp.status.bindings[0]!.version, 1);
        assert.equal(statusResp.status.bindings[0]!.commitIdentity.botLogin, 'gongshu-ai[bot]');
      }

      const stagedRotatePath = path.join(stagingDir, 'github-app-7001.pem');
      writeFileSync(stagedRotatePath, pem2, { mode: 0o600 });
      chmodSync(stagedRotatePath, 0o600);

      // B2 drift check: first-import (expectedExistingBinding: null) when binding already exists MUST reject without deleting staged file
      const driftImportResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: null,
          userConfirmedReplace: true,
          appId: 7001,
          clientId: 'Iv1.7001gongshu',
          installationId: 88001,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(driftImportResp.ok, true);
      if (driftImportResp.ok && driftImportResp.method === 'github_bot.import_bind') {
        assert.equal(driftImportResp.result.status, 'rejected');
        assert.equal(driftImportResp.result.code, 'PROFILE_CONFLICT');
      }
      assert.equal(existsSync(stagedRotatePath), true, 'drifted import MUST NOT delete staged file');

      // B2 drift check: rotate with stale expectedBindingVersion MUST reject without deleting staged file
      const driftRotateResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.rotate_key',
        payload: {
          profileId: 'gongshu',
          bindingId: bindingId!,
          pemSourceMode: 'broker_staged',
          expectedBindingVersion: 99,
          installationId: 88001,
          repositories: ['alice/quest'],
          userConfirmedReplace: true,
        },
      });
      assert.equal(driftRotateResp.ok, true);
      if (driftRotateResp.ok && driftRotateResp.method === 'github_bot.rotate_key') {
        assert.equal(driftRotateResp.result.status, 'rejected');
        assert.equal(driftRotateResp.result.code, 'BINDING_NOT_ACTIVE');
      }
      assert.equal(existsSync(stagedRotatePath), true, 'drifted rotate MUST NOT delete staged file');

      const rotateResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.rotate_key',
        payload: {
          profileId: 'gongshu',
          bindingId: bindingId!,
          pemSourceMode: 'broker_staged',
          expectedBindingVersion: 1,
          installationId: 88001,
          repositories: ['alice/quest'],
          userConfirmedReplace: true,
        },
      });
      assert.equal(rotateResp.ok, true);
      if (rotateResp.ok && rotateResp.method === 'github_bot.rotate_key') {
        assert.equal(rotateResp.result.status, 'rotated');
        assert.equal(rotateResp.result.binding?.version, 2);
      }
      assert.equal(existsSync(stagedRotatePath), false, 'rotated staging github-app-7001.pem MUST be deleted after read');
    } finally {
      await svc2.close();
    }

    // Run 3: Restart recovery confirms version=2 via IPC, then unbind via real github_bot.unbind IPC
    const svc3 = await startWiredService();
    try {
      const statusResp = await sendBotRequest({ version: 1, method: 'github_bot.get_status' });
      assert.equal(statusResp.ok, true);
      if (statusResp.ok && statusResp.method === 'github_bot.get_status') {
        assert.equal(statusResp.status.bindings.length, 1);
        assert.equal(statusResp.status.bindings[0]!.version, 2);
      }

      const unbindResp = await sendBotRequest({
        version: 1,
        method: 'github_bot.unbind',
        payload: {
          profileId: 'gongshu',
          bindingId: bindingId!,
        },
      });
      assert.equal(unbindResp.ok, true);
      if (unbindResp.ok && unbindResp.method === 'github_bot.unbind') {
        assert.equal(unbindResp.result.status, 'unbound');
      }
    } finally {
      await svc3.close();
    }

    // Run 4: Restart recovery confirms unbind persisted via real github_bot.get_status IPC
    const svc4 = await startWiredService();
    try {
      const statusResp = await sendBotRequest({ version: 1, method: 'github_bot.get_status' });
      assert.equal(statusResp.ok, true);
      if (statusResp.ok && statusResp.method === 'github_bot.get_status') {
        assert.equal(statusResp.status.bindings.length, 0);
      }
    } finally {
      await svc4.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
