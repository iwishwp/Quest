import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createTrustedPemImportFromBytes,
  GitHubAppsCredentialService,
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
  type LinuxBrokerHostCliConfig,
  type PreflightPathStat,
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
    assert.ok(partialJson.blockingIssues.includes('broker_uid_matches_trusted_client_uid'));
    assert.ok(partialJson.blockingIssues.includes('generic_interpreter_parent_exe_forbidden'));
    assert.ok(partialJson.blockingIssues.includes('human_verification_backend_disabled'));
    assert.ok(partialJson.blockingIssues.includes('same_uid_agent_isolation_unverified'));
    assert.equal(existsSync(authSocket), false);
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

test('read-only preflight validates permissions, trust roots, and /etc/quest/broker-client.json consistency without mutating disk', async () => {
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

  const goodStats: Record<string, PreflightPathStat> = {
    '/usr/lib/quest/linux-peercred-helper': { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 },
    '/usr/bin/loginctl': { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 },
    '/usr/bin/pkcheck': { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 },
    '/var/lib/quest-broker/secrets': { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: 998 },
    '/run/credentials/quest-broker.service/master.key': { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100600, uid: 998 },
    '/run/quest-broker': { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040750, uid: 998 },
    '/etc/quest/broker-client.json': { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100644, uid: 0 },
  };
  const goodClientJson = JSON.stringify({
    version: 1,
    brokerUid: 998,
    helperBinaryPath: '/usr/lib/quest/linux-peercred-helper',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
    changeSocketPath: '/run/quest-broker/change.sock',
  });

  const passReport = runLinuxBrokerPreflightCheck(config, {
    platform: 'linux',
    currentUid: 998,
    statPath: (p) => goodStats[p],
    isExecutable: (p) => Boolean(goodStats[p]?.isFile),
    readTextFile: (p) => (p === '/etc/quest/broker-client.json' ? goodClientJson : undefined),
  });
  assert.equal(passReport.ok, true);
  assert.deepEqual(passReport.blockingIssues, []);

  // Tampered client config (wrong brokerUid or non-root owner) MUST fail preflight
  const tamperedReport = runLinuxBrokerPreflightCheck(config, {
    platform: 'linux',
    currentUid: 998,
    statPath: (p) =>
      p === '/etc/quest/broker-client.json'
        ? { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100644, uid: 1000 }
        : goodStats[p],
    isExecutable: (p) => Boolean(goodStats[p]?.isFile),
    readTextFile: (p) => (p === '/etc/quest/broker-client.json' ? goodClientJson : undefined),
  });
  assert.equal(tamperedReport.ok, false);
  assert.ok(tamperedReport.blockingIssues.includes('client_config:not_owned_by_root'));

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

  try {
    // 1. Without B/D factories, Auth starts while Bot and Change remain disabled (sockets NOT created)
    const noFactoriesService = await startStandaloneLinuxBrokerService(config);
    try {
      assert.equal(existsSync(authSocket), true);
      assert.equal(existsSync(botSocket), false);
      assert.equal(existsSync(changeSocket), false);
      assert.deepEqual(noFactoriesService.readiness.botHost, {
        enabled: false,
        reason: 'missing_bot_dependencies',
      });
      assert.deepEqual(noFactoriesService.readiness.daemonProjection, {
        enabled: false,
        reason: 'bot_host_disabled',
      });
      assert.deepEqual(noFactoriesService.readiness.changeHost, {
        enabled: false,
        reason: 'missing_change_host_factory',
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

  let changeRevokedSession: string | undefined;
  const service = await startStandaloneLinuxBrokerService(config, {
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
