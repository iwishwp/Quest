import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH,
  type BrokerClientPathStat,
} from './credential-broker/host/client-config.js';
import { isUsableHelperBinary } from './credential-broker/host/linux-peercred.js';
import { resolveDaemonBrokerClientWiring } from './index.js';
import { resolveTaskGitCommitIdentityAsync } from './runtime/commit-identity.js';

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function dirStat(uid = 0, mode = 0o755): BrokerClientPathStat {
  return {
    isFile: false,
    isDirectory: true,
    isSymbolicLink: false,
    isSocket: false,
    mode,
    uid,
    size: 4096,
  };
}

function fileStat(uid = 0, mode = 0o644, size = 256): BrokerClientPathStat {
  return {
    isFile: true,
    isDirectory: false,
    isSymbolicLink: false,
    isSocket: false,
    mode,
    uid,
    size,
  };
}

const GITHUB_PROJECT = {
  isGitRepo: true,
  remoteUrl: 'https://github.com/acme/quest.git',
};

test('daemon broker wiring: keeps pre-broker behavior on non-Linux and when Linux config is missing', async () => {
  const macWiring = resolveDaemonBrokerClientWiring({ platform: 'darwin' });
  assert.equal(macWiring.configResult.status, 'disabled_platform');
  assert.equal(macWiring.trustedBotIdentitySource, undefined);
  assert.equal(macWiring.changeAccessEndpoint, undefined);

  const missingWiring = resolveDaemonBrokerClientWiring({
    platform: 'linux',
    currentUid: 1000,
    statPath: (p) => {
      if (p === '/' || p === '/etc') return { ok: true, stat: dirStat(0, 0o755) };
      return { ok: false, code: 'ENOENT' };
    },
  });
  assert.equal(missingWiring.configResult.status, 'missing');
  assert.equal(missingWiring.trustedBotIdentitySource, undefined);
  assert.equal(missingWiring.changeAccessEndpoint, undefined);

  const resolved = await resolveTaskGitCommitIdentityAsync({
    profileId: 'gongshu',
    project: GITHUB_PROJECT,
    trustedBotIdentitySource: missingWiring.trustedBotIdentitySource,
  });
  assert.equal(resolved.mode, 'unconfigured');
});

test('daemon broker wiring (M1): fails closed with blocked_no_fallback when observed config disappears on read or /etc/quest is untrusted', async () => {
  // M1 Scenario 1: Initial stat sees /etc/quest/broker-client.json, subsequent read returns ENOENT
  const disappearedWiring = resolveDaemonBrokerClientWiring({
    platform: 'linux',
    currentUid: 1000,
    statPath: (p) => {
      if (p === '/' || p === '/etc' || p === '/etc/quest') return { ok: true, stat: dirStat(0, 0o755) };
      if (p === DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH) return { ok: true, stat: fileStat(0, 0o644, 128) };
      return { ok: false, code: 'ENOENT' };
    },
    readConfigFile: () => ({ ok: false, code: 'ENOENT' }),
  });
  assert.equal(disappearedWiring.configResult.status, 'invalid');
  assert.equal(disappearedWiring.configResult.reason, 'config_read_failed');
  assert.ok(disappearedWiring.trustedBotIdentitySource);

  const disappearedIdentity = await resolveTaskGitCommitIdentityAsync({
    profileId: 'gongshu',
    project: GITHUB_PROJECT,
    trustedBotIdentitySource: disappearedWiring.trustedBotIdentitySource,
  });
  assert.equal(disappearedIdentity.mode, 'blocked_no_fallback');

  // M1 Scenario 2: /etc/quest exists with 0777 (or non-root owner) while broker-client.json is missing
  for (const untrustedDir of [dirStat(0, 0o777), dirStat(1000, 0o755)]) {
    const untrustedDirWiring = resolveDaemonBrokerClientWiring({
      platform: 'linux',
      currentUid: 1000,
      statPath: (p) => {
        if (p === '/' || p === '/etc') return { ok: true, stat: dirStat(0, 0o755) };
        if (p === '/etc/quest') return { ok: true, stat: untrustedDir };
        return { ok: false, code: 'ENOENT' };
      },
    });
    assert.equal(untrustedDirWiring.configResult.status, 'invalid');
    assert.equal(untrustedDirWiring.configResult.reason, 'untrusted_config_parent_dir');
    assert.ok(untrustedDirWiring.trustedBotIdentitySource);

    const identity = await resolveTaskGitCommitIdentityAsync({
      profileId: 'gongshu',
      project: GITHUB_PROJECT,
      trustedBotIdentitySource: untrustedDirWiring.trustedBotIdentitySource,
    });
    assert.equal(identity.mode, 'blocked_no_fallback');
  }
});

test('daemon broker wiring: fails closed without personal identity fallback when config is invalid or broker is unreachable', async () => {
  // 1. Present but tampered config (same UID) -> blocked_no_fallback
  const tamperedRaw = JSON.stringify({
    version: 1,
    brokerUid: 1000,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
  });
  const invalidWiring = resolveDaemonBrokerClientWiring({
    platform: 'linux',
    currentUid: 1000,
    statPath: (p) => {
      if (p === '/' || p === '/etc' || p === '/etc/quest') return { ok: true, stat: dirStat(0, 0o755) };
      if (p === DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH) return { ok: true, stat: fileStat(0, 0o644, tamperedRaw.length) };
      return { ok: false, code: 'ENOENT' };
    },
    readConfigFile: () => ({ ok: true, content: tamperedRaw }),
  });
  assert.equal(invalidWiring.configResult.status, 'invalid');
  assert.ok(invalidWiring.trustedBotIdentitySource);
  assert.equal(invalidWiring.changeAccessEndpoint, undefined);

  const invalidIdentity = await resolveTaskGitCommitIdentityAsync({
    profileId: 'gongshu',
    project: GITHUB_PROJECT,
    trustedBotIdentitySource: invalidWiring.trustedBotIdentitySource,
  });
  assert.equal(invalidIdentity.mode, 'blocked_no_fallback');
  assert.equal(invalidIdentity.env.GIT_AUTHOR_NAME, '');
  assert.equal(invalidIdentity.env.GIT_AUTHOR_EMAIL, '');

  // 2. Valid config with stopped/unreachable broker service -> blocked_no_fallback (never falls back!)
  const validRaw = JSON.stringify({
    version: 1,
    brokerUid: 998,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
    changeSocketPath: '/run/quest-broker/change.sock',
  });
  const enabledWiring = resolveDaemonBrokerClientWiring({
    platform: 'linux',
    currentUid: 1000,
    statPath: (p) => {
      if (['/', '/etc', '/etc/quest', '/usr', '/usr/libexec', '/usr/libexec/quest', '/run'].includes(p)) {
        return { ok: true, stat: dirStat(0, 0o755) };
      }
      if (p === DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH) return { ok: true, stat: fileStat(0, 0o644, validRaw.length) };
      if (p === '/usr/libexec/quest/linux-peercred-helper') return { ok: true, stat: fileStat(0, 0o755, 8192) };
      // /run/quest-broker and sockets absent (broker service stopped/unreachable)
      return { ok: false, code: 'ENOENT' };
    },
    readConfigFile: () => ({ ok: true, content: validRaw }),
    readBinaryMagic: () => ELF_MAGIC,
  });
  assert.equal(enabledWiring.configResult.status, 'enabled');
  assert.ok(enabledWiring.trustedBotIdentitySource);
  assert.deepEqual(enabledWiring.changeAccessEndpoint, {
    platform: 'linux',
    socketPath: '/run/quest-broker/change.sock',
    expectServerUid: 998,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
  });

  const unreachableIdentity = await resolveTaskGitCommitIdentityAsync({
    profileId: 'gongshu',
    project: GITHUB_PROJECT,
    trustedBotIdentitySource: enabledWiring.trustedBotIdentitySource,
  });
  assert.equal(unreachableIdentity.mode, 'blocked_no_fallback');
  assert.equal(unreachableIdentity.env.GIT_AUTHOR_NAME, '');
  assert.equal(unreachableIdentity.env.GIT_COMMITTER_EMAIL, '');
  // On a test host without /usr/libexec/quest/linux-peercred-helper on disk,
  // createIsolatedChangeAccess must fail closed (`undefined`).
  assert.equal(enabledWiring.changeAccess, undefined);
});

test('daemon broker wiring: wires createIsolatedChangeAccess when changeSocketPath and usable helper binary exist, and never imports decision client', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const indexSource = fs.readFileSync(
    path.resolve(testDir, 'index.ts'),
    'utf8',
  );
  assert.equal(/^import[^;]*createIsolatedChangeDecisionClient/m.test(indexSource), false);
  assert.equal(/^import[^;]*decision-client/m.test(indexSource), false);

  if (process.platform !== 'linux') return;
  // Resolve a real non-symlink executable ELF binary on disk (handling distros where
  // /usr/bin/true is a symlink, e.g. Ubuntu uutils/coreutils) solely to verify
  // createIsolatedChangeAccess constructs a live ChangeAccess when helper is usable.
  let realElfHelper: string | undefined;
  for (const candidate of ['/usr/bin/true', '/usr/bin/false', '/usr/bin/uname', '/usr/bin/id']) {
    try {
      const resolved = fs.realpathSync(candidate);
      if (isUsableHelperBinary(resolved)) {
        realElfHelper = resolved;
        break;
      }
    } catch {
      // try next candidate
    }
  }
  assert.ok(realElfHelper, 'expected a real non-symlink executable binary on Linux test host');

  const helperAncestors = new Set<string>(['/', '/etc', '/etc/quest', '/run']);
  let dir = path.posix.dirname(realElfHelper);
  while (dir && dir !== '/' && !helperAncestors.has(dir)) {
    helperAncestors.add(dir);
    dir = path.posix.dirname(dir);
  }

  const validRaw = JSON.stringify({
    version: 1,
    brokerUid: (process.getuid?.() ?? 1000) + 1,
    helperBinaryPath: realElfHelper,
    authSocketPath: '/run/quest-broker/auth.sock',
    botSocketPath: '/run/quest-broker/bot.sock',
    changeSocketPath: '/run/quest-broker/change.sock',
    decisionSocketPath: '/run/quest-broker/decision.sock',
  });
  const wiring = resolveDaemonBrokerClientWiring({
    platform: 'linux',
    currentUid: process.getuid?.() ?? 1000,
    statPath: (p) => {
      if (helperAncestors.has(p)) {
        return { ok: true, stat: dirStat(0, 0o755) };
      }
      if (p === DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH) return { ok: true, stat: fileStat(0, 0o644, validRaw.length) };
      if (p === realElfHelper) return { ok: true, stat: fileStat(0, 0o755, 8192) };
      return { ok: false, code: 'ENOENT' };
    },
    readConfigFile: () => ({ ok: true, content: validRaw }),
    readBinaryMagic: () => ELF_MAGIC,
  });
  assert.equal(wiring.configResult.status, 'enabled');
  assert.ok(wiring.changeAccess, 'expected createIsolatedChangeAccess to be wired when changeSocketPath + usable helper exist');
  assert.equal(typeof wiring.changeAccess.authorize, 'function');
});

test('daemon real entrypoint: boots in isolated temp HOME/DB/port and logs clear broker client status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-daemon-entry-test-'));
  const entryTs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'index.ts');
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(process.execPath, ['--import', 'tsx', entryTs], {
      env: {
        ...process.env,
        HOME: tmpDir,
        QUEST_HOST: '127.0.0.1',
        QUEST_PORT: '0',
        QUEST_DB_PATH: path.join(tmpDir, 'quest.sqlite'),
        QUEST_CREDENTIALS_PATH: path.join(tmpDir, 'credentials.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const ready = await new Promise<{ baseUrl: string; brokerLine: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for daemon startup.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 10_000);
      const check = () => {
        const listenMatch = stdout.match(/\[quest-daemon\] listening on (http:\/\/[^\s]+)/);
        const brokerMatch = stdout.match(/\[quest-daemon\] credential broker client: ([^\n]+)/);
        if (listenMatch && brokerMatch) {
          clearTimeout(timer);
          resolve({ baseUrl: listenMatch[1]!, brokerLine: brokerMatch[1]! });
        }
      };
      child!.stdout?.on('data', (chunk) => {
        stdout += String(chunk);
        check();
      });
      child!.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child!.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Daemon exited early (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      });
    });

    assert.match(ready.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(ready.brokerLine.length > 0);
    if (process.platform === 'linux' && !fs.existsSync(DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH)) {
      assert.match(ready.brokerLine, /not configured/);
    }

    const healthRes = await fetch(`${ready.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok?: boolean };
    assert.equal(healthJson.ok, true);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          child?.kill('SIGKILL');
          resolve();
        }, 3000);
        child!.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
