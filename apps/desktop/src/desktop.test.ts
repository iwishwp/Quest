import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveDesktopConfig, resolvePlatformAppDataRoot } from './config.js';
import { DaemonManager, extractActiveTasksFromSnapshot, type ActiveTasksReport } from './daemon-manager.js';
import { DesktopLifecycleController } from './lifecycle.js';
import {
  buildInitialWindowUrl,
  isAllowedDesktopNavigation,
  isSafeExternalUrl,
} from './navigation-guard.js';
import {
  buildSafeDaemonEnv,
  isPosixProcessGroupAlive,
  redactSensitiveText,
  terminateProcessTree,
} from './process-utils.js';
import { evaluateSmokeResult } from './smoke-check.js';
import { buildDesktopSystemAuthStatus } from './system-auth.js';
import { startUiBridgeServer } from './ui-bridge-server.js';

function removeTempDir(dirPath: string): void {
  fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Builds an isolated daemon environment for tests only:
 * - Strips all PATH/Path variants (case-insensitive for Windows) so managed daemons
 *   cannot discover or execute real host CLIs (e.g. codex/agy/pi) during snapshot probes.
 * - Keeps node executable resolution independent of PATH via QUEST_NODE_BIN = process.execPath.
 * - Parent test process keeps its original PATH/Path so Windows `taskkill` remains unaffected.
 */
function buildIsolatedTestDaemonEnv(
  tmpHome: string,
  emptyBinDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  fs.mkdirSync(emptyBinDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toLowerCase() === 'path') continue;
    env[key] = value;
  }
  env.HOME = tmpHome;
  env.USERPROFILE = tmpHome;
  if (platform === 'win32') {
    env.Path = emptyBinDir;
  } else {
    env.PATH = emptyBinDir;
  }
  return env;
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const state = stat.slice(rparen + 2).split(' ')[0];
        if (state === 'Z' || state === 'X') return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

test('resolveDesktopConfig isolates dev instances from stable across Linux, macOS, and Windows paths', () => {
  const linuxAppData = resolvePlatformAppDataRoot('linux', { XDG_CONFIG_HOME: '/tmp/xdg cfg' }, '/home/tester');
  assert.equal(linuxAppData, '/tmp/xdg cfg');

  const macAppData = resolvePlatformAppDataRoot('darwin', {}, '/Users/tester');
  assert.equal(macAppData, path.join('/Users/tester', 'Library', 'Application Support'));

  const winAppData = resolvePlatformAppDataRoot('win32', { APPDATA: 'C:\\Users\\Tester\\AppData\\Roaming' }, 'C:\\Users\\Tester');
  assert.equal(winAppData, 'C:\\Users\\Tester\\AppData\\Roaming');

  const worktreeA = '/tmp/工作区 A/quest main';
  const worktreeB = '/tmp/工作区 B/quest feature';
  const home = '/tmp/fake-home-dir';

  const stableCfg = resolveDesktopConfig({
    platform: 'linux',
    env: { QUEST_DESKTOP_MODE: 'stable' },
    argv: [],
    homeDir: home,
    repoRoot: worktreeA,
    isPackaged: true,
  });
  const devCfgA = resolveDesktopConfig({
    platform: 'linux',
    env: { QUEST_DESKTOP_MODE: 'dev' },
    argv: [],
    homeDir: home,
    repoRoot: worktreeA,
    isPackaged: false,
  });
  const devCfgB = resolveDesktopConfig({
    platform: 'linux',
    env: { QUEST_DESKTOP_MODE: 'dev' },
    argv: [],
    homeDir: home,
    repoRoot: worktreeB,
    isPackaged: false,
  });

  assert.equal(stableCfg.mode, 'stable');
  assert.equal(stableCfg.daemonPort, 4317);
  assert.equal(devCfgA.mode, 'dev');
  assert.equal(devCfgA.daemonPort, 0);
  assert.notEqual(devCfgA.userDataDir, stableCfg.userDataDir);
  assert.notEqual(devCfgA.dbPath, stableCfg.dbPath);
  assert.notEqual(devCfgA.credentialsPath, stableCfg.credentialsPath);
  assert.notEqual(devCfgA.userDataDir, devCfgB.userDataDir);
  assert.notEqual(devCfgA.dbPath, devCfgB.dbPath);
  assert.notEqual(devCfgA.credentialsPath, devCfgB.credentialsPath);
  assert.notEqual(devCfgA.profile, devCfgB.profile);

  // Dev mode refuses pointing directly at the stable default DB or credentials path.
  assert.throws(
    () =>
      resolveDesktopConfig({
        platform: 'linux',
        env: {
          QUEST_DESKTOP_MODE: 'dev',
          QUEST_CREDENTIALS_PATH: path.join(home, '.quest', 'credentials.json'),
        },
        argv: [],
        homeDir: home,
        repoRoot: worktreeA,
      }),
    /stable default credentials path/,
  );
  assert.throws(
    () =>
      resolveDesktopConfig({
        platform: 'linux',
        env: {
          QUEST_DESKTOP_MODE: 'dev',
          QUEST_DB_PATH: path.join(home, '.quest', 'quest.sqlite'),
        },
        argv: [],
        homeDir: home,
        repoRoot: worktreeA,
      }),
    /stable default SQLite path/,
  );
});

test('redactSensitiveText and buildSafeDaemonEnv prevent credential leakage', () => {
  const raw =
    '[quest-daemon] one-time bootstrap code: qboot_abc123XYZ and Bearer qhs_secret999 url=http://127.0.0.1:4317/#token=qhs_hash999';
  const redacted = redactSensitiveText(raw);
  assert.equal(redacted.includes('qboot_abc123XYZ'), false);
  assert.equal(redacted.includes('qhs_secret999'), false);
  assert.equal(redacted.includes('qhs_hash999'), false);
  assert.equal(redacted.includes('[REDACTED]'), true);

  const safeEnv = buildSafeDaemonEnv(
    {
      PATH: '/usr/bin',
      QUEST_PAIRING_TOKEN: 'secret-pairing-token',
      QUEST_WEB_ORIGIN: 'http://evil.example',
      ELECTRON_RUN_AS_NODE: '1',
    },
    {
      host: '127.0.0.1',
      port: 0,
      dbPath: '/tmp/quest-test/quest.sqlite',
    },
  );
  assert.equal(safeEnv.QUEST_PAIRING_TOKEN, undefined);
  assert.equal(safeEnv.QUEST_WEB_ORIGIN, undefined);
  assert.equal(safeEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(safeEnv.QUEST_HOST, '127.0.0.1');
  assert.equal(safeEnv.QUEST_PORT, '0');
  assert.equal(safeEnv.QUEST_DB_PATH, '/tmp/quest-test/quest.sqlite');
});

test('navigation guard enforces same-origin navigation and safe external URLs', () => {
  const origin = 'http://127.0.0.1:51234';
  assert.equal(isAllowedDesktopNavigation('http://127.0.0.1:51234/', origin), true);
  assert.equal(isAllowedDesktopNavigation('http://127.0.0.1:51234/tasks/1#token=abc', origin), true);
  assert.equal(isAllowedDesktopNavigation('http://127.0.0.1:9999/', origin), false);
  assert.equal(isAllowedDesktopNavigation('https://example.com/', origin), false);
  assert.equal(isAllowedDesktopNavigation('file:///etc/passwd', origin), false);
  assert.equal(isAllowedDesktopNavigation('javascript:alert(1)', origin), false);

  assert.equal(isSafeExternalUrl('https://github.com/iwishwp/Quest'), true);
  assert.equal(isSafeExternalUrl('http://127.0.0.1:4317/'), true);
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('data:text/html,<h1>x</h1>'), false);

  assert.equal(buildInitialWindowUrl(origin), 'http://127.0.0.1:51234/');
  assert.equal(
    buildInitialWindowUrl(origin, 'qhs_token+1'),
    'http://127.0.0.1:51234/#token=qhs_token%2B1',
  );
});

test('lifecycle controller keeps tasks running on window close, restores on second instance, and allows cancelling quit', async () => {
  let visible = true;
  let shutdownCalled = 0;
  let exitCalled = 0;
  let promptCalls = 0;
  let confirmResult = false;
  let activeReport: ActiveTasksReport = {
    activeCount: 1,
    activeTaskTitles: ['实现桌面外壳'],
    checkFailed: false,
  };

  const controller = new DesktopLifecycleController({
    showWindow: () => {
      visible = true;
    },
    hideWindow: () => {
      visible = false;
    },
    checkActiveTasks: async () => activeReport,
    confirmQuitWithActiveTasks: async () => {
      promptCalls += 1;
      return confirmResult;
    },
    shutdown: async () => {
      shutdownCalled += 1;
    },
    exitApp: () => {
      exitCalled += 1;
    },
  });

  // Closing window hides to background instead of quitting.
  const closeDecision = controller.handleWindowClose();
  assert.equal(closeDecision.preventDefault, true);
  assert.equal(visible, false);
  assert.equal(shutdownCalled, 0);

  // Second instance / tray click restores window.
  controller.handleActivateOrSecondInstance();
  assert.equal(visible, true);

  // Explicit quit while tasks are running -> user cancels -> tasks keep running.
  confirmResult = false;
  const cancelledQuit = await controller.requestQuit();
  assert.deepEqual(cancelledQuit, { allowed: false, reason: 'cancelled_by_user' });
  assert.equal(promptCalls, 1);
  assert.equal(shutdownCalled, 0);
  assert.equal(exitCalled, 0);
  assert.equal(controller.getIsQuitting(), false);

  // Check-failed state also prompts rather than silently killing tasks.
  activeReport = { activeCount: 0, activeTaskTitles: [], checkFailed: true, error: 'timeout' };
  const cancelledUnknown = await controller.requestQuit();
  assert.deepEqual(cancelledUnknown, { allowed: false, reason: 'cancelled_by_user' });
  assert.equal(promptCalls, 2);
  assert.equal(shutdownCalled, 0);

  // User confirms quit -> shuts down daemon and exits cleanly.
  confirmResult = true;
  const confirmedQuit = await controller.requestQuit();
  assert.deepEqual(confirmedQuit, { allowed: true });
  assert.equal(promptCalls, 3);
  assert.equal(shutdownCalled, 1);
  assert.equal(exitCalled, 1);
  assert.equal(controller.getIsQuitting(), true);
  assert.equal(controller.handleWindowClose().preventDefault, false);
});

test('extractActiveTasksFromSnapshot detects working sessions and queued/delivering messages', () => {
  const summary = extractActiveTasksFromSnapshot({
    tasks: [
      { id: 't1', title: '任务一' },
      { id: 't2', title: '任务二' },
      { id: 't3', title: '空闲任务' },
    ],
    sessions: [
      { taskId: 't1', status: 'working', activeTurnId: 'turn-1' },
      { taskId: 't3', status: 'idle' },
    ],
    messagesByTask: {
      t2: [{ deliveries: [{ status: 'queued' }] }],
      t3: [{ deliveries: [{ status: 'delivered' }] }],
    },
  });
  assert.equal(summary.activeCount, 2);
  assert.deepEqual(summary.activeTaskTitles.sort(), ['任务一', '任务二'].sort());
});

test('DaemonManager + UiBridgeServer: spawns isolated standalone Node daemon with spaces/Chinese path, pairs securely, proxies Web UI/API/WS, and cleans up process tree', async () => {
  const rootTmp = makeTempDir('quest-m352-测试 空间-');
  const tmpHome = path.join(rootTmp, '临时 HOME');
  const emptyBinDir = path.join(rootTmp, 'empty-bin');
  const devDataDirA = path.join(rootTmp, '开发实例 A 数据');
  const devDataDirB = path.join(rootTmp, '开发实例 B 数据');
  fs.mkdirSync(tmpHome, { recursive: true });
  const daemonEnv = buildIsolatedTestDaemonEnv(tmpHome, emptyBinDir);

  const cfgA = resolveDesktopConfig({
    env: {
      HOME: tmpHome,
      QUEST_NODE_BIN: process.execPath,
      QUEST_DESKTOP_MODE: 'dev',
      QUEST_DESKTOP_PROFILE: 'dev-a',
      QUEST_DESKTOP_USER_DATA_DIR: path.join(devDataDirA, 'userData'),
      QUEST_DESKTOP_DATA_DIR: path.join(devDataDirA, 'data'),
    },
    argv: [],
    homeDir: tmpHome,
  });

  const cfgB = resolveDesktopConfig({
    env: {
      HOME: tmpHome,
      QUEST_NODE_BIN: process.execPath,
      QUEST_DESKTOP_MODE: 'dev',
      QUEST_DESKTOP_PROFILE: 'dev-b',
      QUEST_DESKTOP_USER_DATA_DIR: path.join(devDataDirB, 'userData'),
      QUEST_DESKTOP_DATA_DIR: path.join(devDataDirB, 'data'),
    },
    argv: [],
    homeDir: tmpHome,
  });

  const daemonA = new DaemonManager({ config: cfgA, env: daemonEnv });
  const daemonB = new DaemonManager({ config: cfgB, env: daemonEnv });
  let bridgeA: Awaited<ReturnType<typeof startUiBridgeServer>> | null = null;

  try {
    const [startedA, startedB] = await Promise.all([daemonA.start(), daemonB.start()]);
    assert.equal(startedA.managed, true);
    assert.equal(startedB.managed, true);
    assert.ok(startedA.sessionToken?.startsWith('qhs_'));
    assert.ok(startedB.sessionToken?.startsWith('qhs_'));
    assert.notEqual(startedA.baseUrl, startedB.baseUrl);
    assert.equal(fs.existsSync(cfgA.dbPath), true);
    assert.equal(fs.existsSync(cfgB.dbPath), true);

    // Logs must never retain plaintext bootstrap codes or human session tokens.
    const joinedLogs = daemonA.getRecentLogs().join('\n');
    assert.equal(/qboot_[a-zA-Z0-9_-]+/.test(joinedLogs), false);
    assert.equal(joinedLogs.includes(startedA.sessionToken!), false);

    // Pairing security must NOT be relaxed.
    const openBootRes = await fetch(`${startedA.baseUrl}/api/local-bootstrap`);
    assert.equal(openBootRes.status, 403);
    const unauthSnapRes = await fetch(`${startedA.baseUrl}/api/snapshot`);
    assert.equal(unauthSnapRes.status, 401);

    // UI bridge serves existing built Web UI and proxies /api and /ws.
    bridgeA = await startUiBridgeServer({
      daemonBaseUrl: startedA.baseUrl,
      webDistDir: cfgA.webDistDir,
    });

    const htmlRes = await fetch(`${bridgeA.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.equal(html.includes('<div id="root">'), true);

    // Path traversal attempt is blocked.
    const traversalRes = await fetch(`${bridgeA.baseUrl}/..%2f..%2fpackage.json`);
    assert.ok(traversalRes.status === 400 || traversalRes.status === 404);

    // API proxy forwards Authorization header and returns snapshot.
    const proxiedSnapRes = await fetch(`${bridgeA.baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${startedA.sessionToken}` },
    });
    assert.equal(proxiedSnapRes.status, 200);
    const proxiedSnap = (await proxiedSnapRes.json()) as { tasks: unknown[]; seq: number };
    assert.equal(Array.isArray(proxiedSnap.tasks), true);

    // WebSocket upgrade proxy connects cleanly to daemon /ws and forwards live events.
    // Use members: [] so the test never depends on demo roles or triggers real CLI discovery.
    const wsUrl =
      bridgeA.baseUrl.replace(/^http/, 'ws') +
      `/ws?token=${encodeURIComponent(startedA.sessionToken!)}&afterSeq=0`;
    const liveEventPromise = new Promise<{
      postStatus: number;
      event: { type?: string; task?: { title?: string } };
    }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      let postStatus = 0;
      let receivedEvent: { type?: string; task?: { title?: string } } | null = null;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.close();
        reject(err);
      };

      const maybeFinish = () => {
        if (settled || !receivedEvent || postStatus === 0) return;
        settled = true;
        clearTimeout(timer);
        ws.close();
        resolve({ postStatus, event: receivedEvent });
      };

      const timer = setTimeout(() => {
        fail(new Error('WebSocket proxy timed out waiting for task.upserted event'));
      }, 5000);

      ws.addEventListener('open', () => {
        void (async () => {
          try {
            const res = await fetch(`${bridgeA!.baseUrl}/api/tasks`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${startedA.sessionToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                title: '桌面桥接实时事件验证',
                description: 'verify ws proxy',
                tags: ['桌面'],
                members: [],
                clientMsgId: 'desktop-ws-test-1',
              }),
            });
            if (!res.ok) {
              const body = await res.text().catch(() => '');
              fail(new Error(`POST /api/tasks failed (${res.status}): ${body}`));
              return;
            }
            postStatus = res.status;
            maybeFinish();
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        })();
      });
      ws.addEventListener('message', (ev) => {
        const parsed = JSON.parse(String(ev.data)) as { type?: string; task?: { title?: string } };
        if (parsed.type === 'task.upserted' && parsed.task?.title === '桌面桥接实时事件验证') {
          receivedEvent = parsed;
          maybeFinish();
        }
      });
      ws.addEventListener('error', () => {
        fail(new Error('WebSocket proxy error'));
      });
    });
    const { postStatus, event: liveEvent } = await liveEventPromise;
    assert.ok(postStatus === 200 || postStatus === 201);
    assert.equal(liveEvent.type, 'task.upserted');
    assert.equal(liveEvent.task?.title, '桌面桥接实时事件验证');

    // Active task report works via desktop session token.
    const activeReport = await daemonA.checkActiveTasks();
    assert.equal(activeReport.checkFailed, false);
    assert.equal(activeReport.activeCount, 0);

    // Stopping dev instance A must NOT disturb dev instance B.
    await daemonA.stop();
    const healthB = await fetch(`${startedB.baseUrl}/api/health`);
    assert.equal(healthB.status, 200);
    await assert.rejects(() => fetch(`${startedA.baseUrl}/api/health`));
  } finally {
    if (bridgeA) await bridgeA.close();
    await daemonA.stop();
    await daemonB.stop();
    removeTempDir(rootTmp);
  }
});

test('terminateProcessTree stops a spawned child process cleanly', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
    detached: process.platform !== 'win32',
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(child.exitCode, null);

  await terminateProcessTree(child, {
    platform: process.platform,
    detached: process.platform !== 'win32',
    gracefulTimeoutMs: 1000,
  });
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test('B1: same HOME isolates stable credentials and two concurrent dev instances from each other', async () => {
  const rootTmp = makeTempDir('quest-b1-creds-');
  const tmpHome = path.join(rootTmp, 'home');
  const emptyBinDir = path.join(rootTmp, 'empty-bin');
  const stableCredsPath = path.join(tmpHome, '.quest', 'credentials.json');
  fs.mkdirSync(path.dirname(stableCredsPath), { recursive: true });
  const initialStableCreds = {
    baseUrl: 'https://stable.example.invalid',
    projectId: 'synthetic-stable-only',
    roleBotTokens: {},
  };
  fs.writeFileSync(stableCredsPath, JSON.stringify(initialStableCreds, null, 2), 'utf8');
  const daemonEnv = buildIsolatedTestDaemonEnv(tmpHome, emptyBinDir);

  const cfgA = resolveDesktopConfig({
    env: {
      HOME: tmpHome,
      QUEST_NODE_BIN: process.execPath,
      QUEST_DESKTOP_MODE: 'dev',
      QUEST_DESKTOP_PROFILE: 'dev-creds-a',
      QUEST_DESKTOP_USER_DATA_DIR: path.join(rootTmp, 'dev-a', 'userData'),
    },
    argv: [],
    homeDir: tmpHome,
  });
  const cfgB = resolveDesktopConfig({
    env: {
      HOME: tmpHome,
      QUEST_NODE_BIN: process.execPath,
      QUEST_DESKTOP_MODE: 'dev',
      QUEST_DESKTOP_PROFILE: 'dev-creds-b',
      QUEST_DESKTOP_USER_DATA_DIR: path.join(rootTmp, 'dev-b', 'userData'),
    },
    argv: [],
    homeDir: tmpHome,
  });

  const daemonA = new DaemonManager({ config: cfgA, env: daemonEnv });
  const daemonB = new DaemonManager({ config: cfgB, env: daemonEnv });

  try {
    const [startedA, startedB] = await Promise.all([daemonA.start(), daemonB.start()]);

    const snapA1 = (await (
      await fetch(`${startedA.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${startedA.sessionToken}` },
      })
    ).json()) as { gitlabConfig: { projectId: string; baseUrl: string } };
    const snapB1 = (await (
      await fetch(`${startedB.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${startedB.sessionToken}` },
      })
    ).json()) as { gitlabConfig: { projectId: string; baseUrl: string } };

    // Neither dev instance may read the stable credentials file.
    assert.equal(snapA1.gitlabConfig.projectId, '');
    assert.equal(snapB1.gitlabConfig.projectId, '');

    // Writing config in dev A must stay isolated to dev A and never mutate dev B or stable credentials.
    const saveRes = await fetch(`${startedA.baseUrl}/api/providers/gitlab/config`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${startedA.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseUrl: 'https://dev-a.example.invalid',
        projectId: 'synthetic-dev-a-only',
      }),
    });
    assert.equal(saveRes.status, 200);

    const snapA2 = (await (
      await fetch(`${startedA.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${startedA.sessionToken}` },
      })
    ).json()) as { gitlabConfig: { projectId: string } };
    const snapB2 = (await (
      await fetch(`${startedB.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${startedB.sessionToken}` },
      })
    ).json()) as { gitlabConfig: { projectId: string } };

    assert.equal(snapA2.gitlabConfig.projectId, 'synthetic-dev-a-only');
    assert.equal(snapB2.gitlabConfig.projectId, '');
    assert.equal(fs.existsSync(cfgA.credentialsPath), true);
    assert.equal(fs.existsSync(cfgB.credentialsPath), false);

    const stableAfter = JSON.parse(fs.readFileSync(stableCredsPath, 'utf8')) as {
      projectId: string;
      baseUrl: string;
    };
    assert.equal(stableAfter.projectId, 'synthetic-stable-only');
    assert.equal(stableAfter.baseUrl, 'https://stable.example.invalid');
  } finally {
    await daemonA.stop();
    await daemonB.stop();
    removeTempDir(rootTmp);
  }
});

test('M1: terminateProcessTree reaps SIGTERM-ignoring descendants even when parent exits first, and stop() preserves external daemons', async () => {
  if (process.platform !== 'win32') {
    const grandScript =
      "process.on('SIGTERM', () => {}); console.log(process.pid); setTimeout(() => process.exit(0), 6000);";
    // Case A: parent handles SIGTERM and exits immediately while descendant ignores SIGTERM.
    const parentScriptA = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandScript)}], { stdio: 'inherit' });
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    `;
    const parentA = spawn(process.execPath, ['-e', parentScriptA], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [chunkA] = (await once(parentA.stdout, 'data')) as [Buffer];
    const descendantPidA = Number(chunkA.toString('utf8').trim());
    assert.ok(Number.isInteger(descendantPidA) && descendantPidA > 0);

    await terminateProcessTree(parentA, {
      platform: process.platform,
      detached: true,
      gracefulTimeoutMs: 250,
    });

    assert.equal(isPosixProcessGroupAlive(parentA.pid!), false);
    assert.equal(isPidRunning(descendantPidA), false);

    // Case B: parent exits BEFORE terminateProcessTree is even called, leaving a live descendant in the group.
    const parentScriptB = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandScript)}], { stdio: 'inherit' });
      g.unref();
    `;
    const parentB = spawn(process.execPath, ['-e', parentScriptB], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [chunkB] = (await once(parentB.stdout, 'data')) as [Buffer];
    const descendantPidB = Number(chunkB.toString('utf8').trim());
    assert.ok(Number.isInteger(descendantPidB) && descendantPidB > 0);
    if (parentB.exitCode === null) {
      await once(parentB, 'exit');
    }
    assert.equal(isPosixProcessGroupAlive(parentB.pid!), true);
    assert.equal(isPidRunning(descendantPidB), true);

    await terminateProcessTree(parentB, {
      platform: process.platform,
      detached: true,
      gracefulTimeoutMs: 250,
    });

    assert.equal(isPosixProcessGroupAlive(parentB.pid!), false);
    assert.equal(isPidRunning(descendantPidB), false);
  }

  // External unmanaged daemon must NOT be terminated when DaemonManager.stop() is called.
  const rootTmp = makeTempDir('quest-m1-ext-');
  const tmpHome = path.join(rootTmp, 'home');
  const emptyBinDir = path.join(rootTmp, 'empty-bin');
  fs.mkdirSync(tmpHome, { recursive: true });
  const daemonEnv = buildIsolatedTestDaemonEnv(tmpHome, emptyBinDir);
  const ownerCfg = resolveDesktopConfig({
    env: {
      HOME: tmpHome,
      QUEST_NODE_BIN: process.execPath,
      QUEST_DESKTOP_MODE: 'dev',
      QUEST_DESKTOP_USER_DATA_DIR: path.join(rootTmp, 'owner', 'userData'),
    },
    argv: [],
    homeDir: tmpHome,
  });
  const ownerDaemon = new DaemonManager({ config: ownerCfg, env: daemonEnv });
  try {
    const started = await ownerDaemon.start();
    const externalCfg = resolveDesktopConfig({
      env: {
        HOME: tmpHome,
        QUEST_NODE_BIN: process.execPath,
        QUEST_DESKTOP_MODE: 'dev',
        QUEST_DESKTOP_DAEMON_URL: started.baseUrl,
        QUEST_DESKTOP_USER_DATA_DIR: path.join(rootTmp, 'attached', 'userData'),
      },
      argv: [],
      homeDir: tmpHome,
    });
    const attached = new DaemonManager({ config: externalCfg, env: daemonEnv });
    const attachedResult = await attached.start();
    assert.equal(attachedResult.managed, false);
    await attached.stop();

    const healthAfter = await fetch(`${started.baseUrl}/api/health`);
    assert.equal(healthAfter.status, 200);
  } finally {
    await ownerDaemon.stop();
    removeTempDir(rootTmp);
  }
});

test('M2: cross-platform dev script avoids POSIX env prefix and strips inherited stable overrides', async () => {
  const pkgPath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
  assert.ok(pkg.scripts?.dev);
  assert.equal(/^[A-Z0-9_]+=/.test(pkg.scripts.dev.trim()), false);

  const devLauncherUrl = new URL('../scripts/dev.mjs', import.meta.url);
  const { buildDevLaunchEnv } = (await import(devLauncherUrl.href)) as {
    buildDevLaunchEnv: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  };

  const dirtyEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    QUEST_DESKTOP_MODE: 'stable',
    QUEST_PORT: '4317',
    QUEST_DB_PATH: '/home/tester/.quest/quest.sqlite',
    QUEST_CREDENTIALS_PATH: '/home/tester/.quest/credentials.json',
    QUEST_DESKTOP_USER_DATA_DIR: '/home/tester/.config/Quest',
  };
  const cleanDevEnv = buildDevLaunchEnv(dirtyEnv);
  assert.equal(cleanDevEnv.QUEST_DESKTOP_MODE, 'dev');
  assert.equal(cleanDevEnv.QUEST_PORT, undefined);
  assert.equal(cleanDevEnv.QUEST_DB_PATH, undefined);
  assert.equal(cleanDevEnv.QUEST_CREDENTIALS_PATH, undefined);
  assert.equal(cleanDevEnv.QUEST_DESKTOP_USER_DATA_DIR, undefined);

  const resolved = resolveDesktopConfig({
    platform: 'win32',
    env: cleanDevEnv,
    argv: ['electron', '.', '--dev'],
    homeDir: 'C:\\Users\\Tester',
    repoRoot: 'C:\\work\\quest-dev',
  });
  assert.equal(resolved.mode, 'dev');
  assert.equal(resolved.daemonPort, 0);
  assert.equal(resolved.dbPath.includes('Quest-Dev'), true);
  assert.equal(resolved.credentialsPath.includes('Quest-Dev'), true);
});

test('M3: evaluateSmokeResult requires genuine authenticated board and rejects pairing/error/unisolated states', () => {
  const passing = evaluateSmokeResult({
    daemonManaged: true,
    daemonConnected: true,
    dbIsolated: true,
    credentialsIsolated: true,
    renderer: {
      title: 'Quest — Agent Workbench',
      origin: 'http://127.0.0.1:41234',
      hashCleared: true,
      hasRequire: false,
      hasProcess: false,
      hasDesktopBridge: true,
      bridgePlatform: 'linux',
      hasPairingPrompt: false,
      hasErrorBanner: false,
      hasStoredHumanToken: true,
      hasAuthenticatedBoard: true,
      bodyLength: 240,
    },
  });
  assert.equal(passing.passed, true);
  assert.deepEqual(passing.failureReasons, []);

  // Negative case: pairing screen contains "Quest" in text but is NOT authenticated.
  const stuckPairing = evaluateSmokeResult({
    daemonManaged: true,
    daemonConnected: true,
    dbIsolated: true,
    credentialsIsolated: true,
    renderer: {
      title: 'Quest — Agent Workbench',
      origin: 'http://127.0.0.1:41234',
      hashCleared: true,
      hasRequire: false,
      hasProcess: false,
      hasDesktopBridge: true,
      bridgePlatform: 'linux',
      hasPairingPrompt: true,
      hasErrorBanner: false,
      hasStoredHumanToken: false,
      hasAuthenticatedBoard: false,
      bodyLength: 120,
    },
  });
  assert.equal(stuckPairing.passed, false);
  assert.ok(stuckPairing.failureReasons.includes('stuck_on_pairing_prompt'));
  assert.ok(stuckPairing.failureReasons.includes('human_session_token_missing'));
  assert.ok(stuckPairing.failureReasons.includes('authenticated_board_not_loaded'));

  // Negative case: security/isolation regressions must fail.
  const insecure = evaluateSmokeResult({
    daemonManaged: true,
    daemonConnected: true,
    dbIsolated: false,
    credentialsIsolated: false,
    renderer: {
      hashCleared: false,
      hasRequire: true,
      hasProcess: true,
      hasDesktopBridge: false,
      hasPairingPrompt: false,
      hasErrorBanner: true,
      hasStoredHumanToken: true,
      hasAuthenticatedBoard: true,
    },
  });
  assert.equal(insecure.passed, false);
  assert.ok(insecure.failureReasons.includes('db_not_isolated'));
  assert.ok(insecure.failureReasons.includes('credentials_not_isolated'));
  assert.ok(insecure.failureReasons.includes('url_hash_not_cleared'));
  assert.ok(insecure.failureReasons.includes('renderer_exposed_require'));
  assert.ok(insecure.failureReasons.includes('error_banner_visible'));
});

test('test daemon env helper strips all PATH/Path case variants for POSIX and Windows CLI isolation', () => {
  const rootTmp = makeTempDir('quest-path-iso-');
  const tmpHome = path.join(rootTmp, 'home');
  const emptyBin = path.join(rootTmp, 'empty-bin');
  try {
    const posixEnv = buildIsolatedTestDaemonEnv(
      tmpHome,
      emptyBin,
      { PATH: '/fake/codex/bin:/usr/bin', Path: '/fake/win/bin', KEEP_ME: '1' },
      'linux',
    );
    assert.equal(posixEnv.PATH, emptyBin);
    assert.equal(posixEnv.Path, undefined);
    assert.equal(posixEnv.KEEP_ME, '1');

    const winEnv = buildIsolatedTestDaemonEnv(
      tmpHome,
      emptyBin,
      { PATH: 'C:\\fake\\codex', Path: 'C:\\Windows\\System32', KEEP_ME: '1' },
      'win32',
    );
    assert.equal(winEnv.Path, emptyBin);
    assert.equal(winEnv.PATH, undefined);
    assert.equal(winEnv.KEEP_ME, '1');
  } finally {
    removeTempDir(rootTmp);
  }
});

test('desktop system-auth narrow status reports platform availability without exposing secrets or assuming Git credentials', () => {
  const macOk = buildDesktopSystemAuthStatus('darwin', true);
  assert.equal(macOk.platform, 'darwin');
  assert.equal(macOk.encryptionAvailable, true);
  assert.match(macOk.providerLabel, /Keychain/);
  assert.match(macOk.detail, /不代表本机 Git/);

  const winOk = buildDesktopSystemAuthStatus('win32', true);
  assert.equal(winOk.platform, 'win32');
  assert.equal(winOk.encryptionAvailable, true);
  assert.match(winOk.providerLabel, /Windows/);
  assert.match(winOk.detail, /不代表本机 Git/);

  const linuxUnavailable = buildDesktopSystemAuthStatus('linux', false);
  assert.equal(linuxUnavailable.platform, 'linux');
  assert.equal(linuxUnavailable.encryptionAvailable, false);
  assert.match(linuxUnavailable.detail, /Secret Service|libsecret/);
});

test('Linux display launch helper defaults Wayland sessions to ozone-platform-hint=auto while respecting X11, user overrides, and GPU/sandbox safety', async () => {
  const pkgPath = path.resolve(process.cwd(), 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
  assert.ok(pkg.scripts?.start);
  assert.equal(/^[A-Z0-9_]+=/.test(pkg.scripts.start.trim()), false);

  const launchUtilsUrl = new URL('../scripts/launch-utils.mjs', import.meta.url);
  const { isLinuxWaylandSession, buildElectronDisplayArgs, buildElectronLaunchArgs } = (await import(
    launchUtilsUrl.href,
  )) as {
    isLinuxWaylandSession: (platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv) => boolean;
    buildElectronDisplayArgs: (opts?: {
      platform?: NodeJS.Platform;
      env?: NodeJS.ProcessEnv;
      extraArgs?: string[];
    }) => string[];
    buildElectronLaunchArgs: (opts?: {
      baseArgs?: string[];
      platform?: NodeJS.Platform;
      env?: NodeJS.ProcessEnv;
      extraArgs?: string[];
    }) => string[];
  };

  // Linux Wayland session (niri / sway / GNOME Wayland) with XWayland DISPLAY also set:
  const niriWaylandEnv: NodeJS.ProcessEnv = {
    XDG_SESSION_TYPE: 'wayland',
    WAYLAND_DISPLAY: 'wayland-1',
    DISPLAY: ':0',
  };
  assert.equal(isLinuxWaylandSession('linux', niriWaylandEnv), true);
  assert.deepEqual(
    buildElectronDisplayArgs({ platform: 'linux', env: niriWaylandEnv, extraArgs: [] }),
    ['--ozone-platform-hint=auto'],
  );

  // Wayland session without XDG_SESSION_TYPE (minimal compositor) still detects WAYLAND_DISPLAY.
  assert.equal(isLinuxWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true);

  // Pure X11 session (even if stale WAYLAND_DISPLAY exists) is left untouched.
  const x11Env: NodeJS.ProcessEnv = {
    XDG_SESSION_TYPE: 'x11',
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-1',
  };
  assert.equal(isLinuxWaylandSession('linux', x11Env), false);
  assert.deepEqual(buildElectronDisplayArgs({ platform: 'linux', env: x11Env, extraArgs: [] }), []);

  // Windows and macOS are never given Linux Ozone flags or unconditional --disable-gpu.
  assert.deepEqual(
    buildElectronDisplayArgs({ platform: 'win32', env: niriWaylandEnv, extraArgs: [] }),
    [],
  );
  assert.deepEqual(
    buildElectronDisplayArgs({ platform: 'darwin', env: niriWaylandEnv, extraArgs: [] }),
    [],
  );

  // Explicit user CLI overrides (--ozone-platform / --ozone-platform-hint) are respected.
  assert.deepEqual(
    buildElectronLaunchArgs({
      baseArgs: ['.', '--dev'],
      platform: 'linux',
      env: niriWaylandEnv,
      extraArgs: ['--ozone-platform=x11'],
    }),
    ['.', '--dev', '--ozone-platform=x11'],
  );
  assert.deepEqual(
    buildElectronLaunchArgs({
      baseArgs: ['.'],
      platform: 'linux',
      env: niriWaylandEnv,
      extraArgs: ['--ozone-platform', 'x11'],
    }),
    ['.', '--ozone-platform', 'x11'],
  );
  assert.deepEqual(
    buildElectronLaunchArgs({
      baseArgs: ['.', '--dev'],
      platform: 'linux',
      env: niriWaylandEnv,
      extraArgs: ['--ozone-platform-hint=x11'],
    }),
    ['.', '--dev', '--ozone-platform-hint=x11'],
  );

  // Explicit user ELECTRON_OZONE_PLATFORM_HINT env var is respected without injecting duplicates.
  assert.deepEqual(
    buildElectronDisplayArgs({
      platform: 'linux',
      env: { ...niriWaylandEnv, ELECTRON_OZONE_PLATFORM_HINT: 'x11' },
      extraArgs: [],
    }),
    [],
  );

  // Explicit GPU disable fallback is opt-in only, deduplicated, and never disables sandbox.
  const gpuFallbackArgs = buildElectronDisplayArgs({
    platform: 'linux',
    env: { ...niriWaylandEnv, QUEST_DESKTOP_DISABLE_GPU: '1' },
    extraArgs: [],
  });
  assert.deepEqual(gpuFallbackArgs, ['--ozone-platform-hint=auto', '--disable-gpu']);
  assert.equal(gpuFallbackArgs.includes('--no-sandbox'), false);

  const dedupGpuArgs = buildElectronLaunchArgs({
    baseArgs: ['.', '--dev'],
    platform: 'linux',
    env: { ...niriWaylandEnv, QUEST_DESKTOP_DISABLE_GPU: '1' },
    extraArgs: ['--disable-gpu'],
  });
  assert.deepEqual(dedupGpuArgs, ['.', '--dev', '--ozone-platform-hint=auto', '--disable-gpu']);

  // resolveDesktopConfig parses disableGpu opt-in without enabling it by default.
  const defaultCfg = resolveDesktopConfig({
    platform: 'linux',
    env: niriWaylandEnv,
    argv: ['electron', '.'],
    homeDir: '/tmp/fake-home-dir',
    repoRoot: '/tmp/fake-repo',
  });
  assert.equal(defaultCfg.disableGpu, false);

  const envGpuCfg = resolveDesktopConfig({
    platform: 'linux',
    env: { ...niriWaylandEnv, QUEST_DESKTOP_DISABLE_GPU: '1' },
    argv: ['electron', '.'],
    homeDir: '/tmp/fake-home-dir',
    repoRoot: '/tmp/fake-repo',
  });
  assert.equal(envGpuCfg.disableGpu, true);

  const cliGpuCfg = resolveDesktopConfig({
    platform: 'linux',
    env: niriWaylandEnv,
    argv: ['electron', '.', '--disable-gpu'],
    homeDir: '/tmp/fake-home-dir',
    repoRoot: '/tmp/fake-repo',
  });
  assert.equal(cliGpuCfg.disableGpu, true);
});

test('DaemonManager.rotateHumanSession rotates managed hsess-*, invokes onSessionRotated, revokes old token, and refuses external daemon', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-rotate-mgr-'));
  const tmpHome = path.join(rootTmp, 'home');
  const emptyBinDir = path.join(rootTmp, 'empty-bin');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(emptyBinDir, { recursive: true });
  const daemonEnv = buildIsolatedTestDaemonEnv(tmpHome, emptyBinDir);

  const cfg = resolveDesktopConfig({
    env: {
      HOME: tmpHome,
      QUEST_NODE_BIN: process.execPath,
      QUEST_DESKTOP_MODE: 'dev',
      QUEST_DESKTOP_PROFILE: 'rotate-test',
      QUEST_DESKTOP_USER_DATA_DIR: path.join(rootTmp, 'userData'),
    },
    argv: [],
    homeDir: tmpHome,
  });

  const rotationStates: Array<{ state: 'started' | 'failed'; rotationId: string }> = [];
  const rotated: Array<{ previousSessionId: string; sessionId: string; token: string; rotationId: string }> = [];
  const mgr = new DaemonManager({
    config: cfg,
    env: daemonEnv,
    onSessionRotationState: (info) => rotationStates.push(info),
    onSessionRotated: (info) => rotated.push(info),
  });

  try {
    const started = await mgr.start();
    assert.equal(started.managed, true);
    const oldSessionId = started.sessionId!;
    const oldToken = started.sessionToken!;

    const rotRes = await mgr.rotateHumanSession();
    assert.equal(rotRes.valid, true);
    assert.ok(rotRes.sessionId && rotRes.sessionId.startsWith('hsess-'));
    assert.notEqual(rotRes.sessionId, oldSessionId);
    assert.equal(rotationStates.length, 1);
    assert.equal(rotationStates[0]!.state, 'started');
    assert.equal(rotated.length, 1);
    assert.equal(rotated[0]!.rotationId, rotationStates[0]!.rotationId);
    assert.equal(rotated[0]!.previousSessionId, oldSessionId);
    assert.equal(rotated[0]!.sessionId, rotRes.sessionId);
    assert.ok(rotated[0]!.token.startsWith('qhs_'));
    assert.notEqual(rotated[0]!.token, oldToken);

    const oldCheck = await fetch(`${started.baseUrl}/api/auth/grants`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    assert.equal(oldCheck.status, 401);

    const newCheck = await fetch(`${started.baseUrl}/api/auth/grants`, {
      headers: { Authorization: `Bearer ${rotated[0]!.token}` },
    });
    assert.equal(newCheck.status, 200);

    // Revoke current session then attempt rotate -> must emit started + failed!
    const revokeRes = await fetch(`${started.baseUrl}/api/auth/sessions/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotated[0]!.token}` },
    });
    assert.equal(revokeRes.status, 200);
    const failedRot = await mgr.rotateHumanSession();
    assert.equal(failedRot.valid, false);
    assert.equal(rotationStates.length, 3);
    assert.equal(rotationStates[1]!.state, 'started');
    assert.equal(rotationStates[2]!.state, 'failed');
    assert.equal(rotationStates[2]!.rotationId, rotationStates[1]!.rotationId);
  } finally {
    await mgr.stop();
    removeTempDir(rootTmp);
  }
});
