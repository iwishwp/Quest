import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertNoSensitiveParams,
  EXIT_CODES,
  isSensitiveKeyName,
  runCli,
  savePendingReceipt,
  scrubSecrets,
  validateBaseUrl,
} from './index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI_DIST_BIN = path.resolve(__dirname, '..', 'dist', 'bin.js');
const DAEMON_DIST_ENTRY = path.resolve(REPO_ROOT, 'apps', 'daemon', 'dist', 'index.js');

function createCapturedIo(opts?: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdinText?: string;
  fetchImpl?: typeof fetch;
}) {
  let stdout = '';
  let stderr = '';
  const io = {
    env: opts?.env ?? {},
    cwd: opts?.cwd ?? process.cwd(),
    stdin: Readable.from([opts?.stdinText ?? '']),
    stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
    fetchImpl: opts?.fetchImpl,
  };
  return {
    io,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function runBin(opts: {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinText?: string;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_DIST_BIN, ...opts.args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
  });
}

async function startIsolatedDaemon(tmpRoot: string): Promise<{
  baseUrl: string;
  bootstrapCode: string;
  stop: () => Promise<void>;
}> {
  const isolatedHome = path.join(tmpRoot, 'home');
  await mkdir(isolatedHome, { recursive: true });
  const dbPath = path.join(tmpRoot, 'quest.sqlite');
  const credentialsPath = path.join(tmpRoot, 'credentials.json');

  const child = spawn(process.execPath, [DAEMON_DIST_ENTRY], {
    cwd: tmpRoot,
    env: {
      ...process.env,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      QUEST_HOST: '127.0.0.1',
      QUEST_PORT: '0',
      QUEST_DB_PATH: dbPath,
      QUEST_CREDENTIALS_PATH: credentialsPath,
      QUEST_PAIRING_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';

  const ready = await new Promise<{ baseUrl: string; bootstrapCode: string }>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for daemon startup.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 15_000);

    const check = () => {
      const urlMatch = stdout.match(/\[quest-daemon\] listening on (http:\/\/127\.0\.0\.1:\d+)/);
      const codeMatch = stdout.match(/\[quest-daemon\] one-time bootstrap code: (qboot_\S+)/);
      if (urlMatch && codeMatch) {
        clearTimeout(timeout);
        resolve({ baseUrl: urlMatch[1]!, bootstrapCode: codeMatch[1]! });
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      check();
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Daemon exited prematurely (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  const stop = async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  };

  return { ...ready, stop };
}

async function humanJsonRequest<T>(
  baseUrl: string,
  method: string,
  pathname: string,
  token?: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Human setup ${method} ${pathname} failed (${res.status}): ${text}`);
  }
  return JSON.parse(text) as T;
}

test('offline --help and --version never require or leak tokens', async () => {
  const secret = 'qag_super_secret_should_never_leak_12345';
  const helpCap = createCapturedIo({ env: { QUEST_AGENT_TOKEN: secret } });
  const helpCode = await runCli(['--help'], helpCap.io);
  assert.equal(helpCode, EXIT_CODES.OK);
  assert.match(helpCap.getStdout(), /Quest CLI for authorized local Agents/);
  assert.equal(helpCap.getStdout().includes(secret), false);
  assert.equal(helpCap.getStderr().includes(secret), false);

  const verCap = createCapturedIo({ env: { QUEST_AGENT_TOKEN: secret } });
  const verCode = await runCli(['--version', '--json'], verCap.io);
  assert.equal(verCode, EXIT_CODES.OK);
  const verJson = JSON.parse(verCap.getStdout()) as { ok: boolean; data: { version: string } };
  assert.equal(verJson.ok, true);
  assert.match(verJson.data.version, /^\d+\.\d+\.\d+/);
  assert.equal(verCap.getStdout().includes(secret), false);
});

test('rejects --token CLI flag to prevent secret leakage', async () => {
  const cap = createCapturedIo();
  const code = await runCli(['project', 'list', '--token', 'qag_leaked_arg', '--json'], cap.io);
  assert.equal(code, EXIT_CODES.USAGE);
  const out = JSON.parse(cap.getStdout()) as { ok: boolean; code: string; message: string };
  assert.equal(out.ok, false);
  assert.equal(out.code, 'insecure_token_flag');
  assert.equal(cap.getStdout().includes('qag_leaked_arg'), false);
});

test('URL validation enforces loopback by default and HTTPS + allowlist for remote hosts', () => {
  assert.equal(validateBaseUrl('http://127.0.0.1:4317/'), 'http://127.0.0.1:4317');
  assert.equal(validateBaseUrl('http://localhost:4317'), 'http://localhost:4317');
  assert.equal(validateBaseUrl('http://[::1]:4317'), 'http://[::1]:4317');

  assert.throws(
    () => validateBaseUrl('http://evil.example.com:4317'),
    (err: unknown) => (err as { code?: string }).code === 'untrusted_url',
  );
  assert.throws(
    () => validateBaseUrl('https://evil.example.com'),
    (err: unknown) => (err as { code?: string }).code === 'untrusted_url',
  );
  assert.throws(
    () => validateBaseUrl('http://quest.internal.example', 'quest.internal.example'),
    (err: unknown) => (err as { code?: string }).code === 'untrusted_url',
  );
  assert.equal(
    validateBaseUrl('https://quest.internal.example/api-prefix/', 'quest.internal.example'),
    'https://quest.internal.example/api-prefix',
  );
  assert.throws(
    () => validateBaseUrl('http://user:pass@127.0.0.1:4317'),
    (err: unknown) => (err as { code?: string }).code === 'url_embedded_credentials_forbidden',
  );
});

test('blocks HTTP redirects so bearer tokens cannot be forwarded to untrusted hosts', async () => {
  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'https://evil.example.com/steal' });
    res.end();
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  const addr = redirectServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;

  try {
    const token = 'qag_redirect_test_token_999';
    const cap = createCapturedIo({
      env: { QUEST_URL: url, QUEST_AGENT_TOKEN: token },
    });
    const code = await runCli(['ops', '--json'], cap.io);
    assert.equal(code, EXIT_CODES.USAGE);
    const out = JSON.parse(cap.getStdout()) as { ok: boolean; code: string };
    assert.equal(out.ok, false);
    assert.equal(out.code, 'redirect_blocked');
    assert.equal(cap.getStdout().includes(token), false);
  } finally {
    await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
  }
});

test('requires --idempotency-key when resuming with --approval-id and blocks sensitive receipt fields', async () => {
  const cap = createCapturedIo({
    env: { QUEST_AGENT_TOKEN: 'qag_dummy_token_1234' },
  });
  const code = await runCli(
    [
      'task',
      'create',
      '--title',
      'Demo',
      '--description',
      'Desc',
      '--approval-id',
      'apr-123',
      '--json',
    ],
    cap.io,
  );
  assert.equal(code, EXIT_CODES.USAGE);
  const out = JSON.parse(cap.getStdout()) as { code: string };
  assert.equal(out.code, 'idempotency_key_required_for_resume');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'quest-cli-receipt-'));
  try {
    await assert.rejects(
      () =>
        savePendingReceipt(
          path.join(tmpDir, 'bad.json'),
          {
            version: 1,
            operationId: 'project.clone',
            params: { remoteUrl: 'https://example.com/repo.git', personalPat: 'secret-value' },
            createdAt: new Date().toISOString(),
          },
          tmpDir,
        ),
      (err: unknown) => (err as { code?: string }).code === 'sensitive_param_forbidden',
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('B1/B2: sensitive key and value detection avoids path false positives and blocks credentials pre-flight', () => {
  // Normal path/author keys must NOT be flagged
  assert.equal(isSensitiveKeyName('rootPath'), false);
  assert.equal(isSensitiveKeyName('targetPath'), false);
  assert.equal(isSensitiveKeyName('repoPath'), false);
  assert.equal(isSensitiveKeyName('filePath'), false);
  assert.equal(isSensitiveKeyName('authorName'), false);

  // Sensitive keys must be flagged
  assert.equal(isSensitiveKeyName('pat'), true);
  assert.equal(isSensitiveKeyName('personalPat'), true);
  assert.equal(isSensitiveKeyName('apiKey'), true);
  assert.equal(isSensitiveKeyName('api_key'), true);
  assert.equal(isSensitiveKeyName('accessToken'), true);
  assert.equal(isSensitiveKeyName('password'), true);
  assert.equal(isSensitiveKeyName('authorization'), true);

  // Normal non-sensitive params (including standard ssh://git@...) pass
  assert.doesNotThrow(() =>
    assertNoSensitiveParams({
      rootPath: '/tmp/my-project',
      targetPath: '/tmp/checkout',
      remoteUrl: 'https://example.invalid/repo.git',
      sshUrl: 'ssh://git@example.invalid/org/repo.git',
      title: 'Normal task',
      description: 'Safe description',
    }),
  );

  // Sensitive values (nested, Bearer, Quest tokens, Git URLs with creds) are rejected
  for (const bad of [
    { description: 'Bearer SYNTHETIC_CLI_NOTE' },
    { nested: { notes: ['Contains qag_1234567890abcdef inside'] } },
    { remoteUrl: 'https://user:pass@example.invalid/repo.git' },
    { remoteUrl: 'https://token123@example.invalid/repo.git' },
    { remoteUrl: 'ssh://git:pass@example.invalid/repo.git' },
  ]) {
    assert.throws(
      () => assertNoSensitiveParams(bad),
      (err: unknown) => (err as { code?: string }).code === 'sensitive_param_forbidden',
    );
  }
});

test('B1: post-ticket receipt write failure preserves exit 10, approval.id, and idempotencyKey', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'quest-cli-post-ticket-'));
  const receiptPath = path.join(tmpDir, 'race-receipt.json');

  const stubServer = http.createServer((_req, res) => {
    // Simulate a race where the target path turns into a directory after preflight but before write
    mkdir(receiptPath, { recursive: true })
      .then(() => {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            operationId: 'project.bind',
            decision: 'require_approval',
            outcome: 'pending_approval',
            auditId: 'aud-race-1',
            approval: {
              id: 'apr-race-123',
              operationId: 'project.bind',
              requesterKind: 'external_agent',
              requesterId: 'grant:g1',
              requesterName: 'agent',
              scopeKind: 'quest',
              paramsFingerprint: 'fp-race',
              status: 'pending',
              createdAt: Date.now(),
            },
          }),
        );
      })
      .catch(() => {
        res.writeHead(500);
        res.end();
      });
  });

  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const addr = stubServer.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const cap = createCapturedIo({
      cwd: tmpDir,
      env: {
        QUEST_URL: `http://127.0.0.1:${addr.port}`,
        QUEST_AGENT_TOKEN: 'qag_post_ticket_test_token_1234',
      },
    });
    const code = await runCli(
      [
        'project',
        'bind',
        '--path',
        '.',
        '--idempotency-key',
        'idem-race-1',
        '--save-request',
        receiptPath,
        '--json',
      ],
      cap.io,
    );
    assert.equal(code, EXIT_CODES.PENDING_APPROVAL);
    const out = JSON.parse(cap.getStdout()) as {
      status: string;
      idempotencyKey: string;
      approval: { id: string };
      resume: { approvalId: string; idempotencyKey: string; saveRequestError?: string };
    };
    assert.equal(out.status, 'pending_approval');
    assert.equal(out.approval.id, 'apr-race-123');
    assert.equal(out.idempotencyKey, 'idem-race-1');
    assert.equal(out.resume.approvalId, 'apr-race-123');
    assert.equal(out.resume.idempotencyKey, 'idem-race-1');
    assert.ok(out.resume.saveRequestError && out.resume.saveRequestError.length > 0);
  } finally {
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('B3: rejects human session, bootstrap, and pairing tokens before any network request', async () => {
  let requestCount = 0;
  const countingServer = http.createServer((_req, res) => {
    requestCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  await new Promise<void>((resolve) => countingServer.listen(0, '127.0.0.1', resolve));
  const addr = countingServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}`;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'quest-cli-b3-'));

  try {
    const humanToken = 'qhs_synthetic_human_session_12345678';
    const bootCode = 'qboot_synthetic_bootstrap_12345678';
    const pairingToken = 'synthetic-pairing-secret-1234';

    const humanTokenFile = path.join(tmpDir, 'human.token');
    await writeFile(humanTokenFile, `${humanToken}\n`, { mode: 0o600 });

    // 1. Env var with qhs_
    const envCap = createCapturedIo({
      cwd: tmpDir,
      env: { QUEST_URL: url, QUEST_AGENT_TOKEN: humanToken },
    });
    assert.equal(await runCli(['project', 'list', '--json'], envCap.io), EXIT_CODES.AUTH);
    assert.equal(JSON.parse(envCap.getStdout()).code, 'human_session_token_forbidden');
    assert.equal(envCap.getStdout().includes(humanToken), false);

    // 2. --token-file with qhs_
    const fileCap = createCapturedIo({
      cwd: tmpDir,
      env: { QUEST_URL: url },
    });
    assert.equal(
      await runCli(['project', 'list', '--token-file', humanTokenFile, '--json'], fileCap.io),
      EXIT_CODES.AUTH,
    );
    assert.equal(JSON.parse(fileCap.getStdout()).code, 'human_session_token_forbidden');
    assert.equal(fileCap.getStdout().includes(humanToken), false);

    // 3. --token-stdin with qhs_
    const stdinCap = createCapturedIo({
      cwd: tmpDir,
      env: { QUEST_URL: url },
      stdinText: `${humanToken}\n`,
    });
    assert.equal(
      await runCli(['project', 'list', '--token-stdin', '--json'], stdinCap.io),
      EXIT_CODES.AUTH,
    );
    assert.equal(JSON.parse(stdinCap.getStdout()).code, 'human_session_token_forbidden');
    assert.equal(stdinCap.getStdout().includes(humanToken), false);

    // 4. Bootstrap code & arbitrary pairing token
    const bootCap = createCapturedIo({
      cwd: tmpDir,
      env: { QUEST_URL: url, QUEST_AGENT_TOKEN: bootCode },
    });
    assert.equal(await runCli(['project', 'list', '--json'], bootCap.io), EXIT_CODES.AUTH);
    assert.equal(JSON.parse(bootCap.getStdout()).code, 'bootstrap_code_forbidden');
    assert.equal(bootCap.getStdout().includes(bootCode), false);

    const pairCap = createCapturedIo({
      cwd: tmpDir,
      env: { QUEST_URL: url, QUEST_AGENT_TOKEN: pairingToken },
    });
    assert.equal(await runCli(['project', 'list', '--json'], pairCap.io), EXIT_CODES.AUTH);
    assert.equal(JSON.parse(pairCap.getStdout()).code, 'non_agent_grant_token_forbidden');
    assert.equal(pairCap.getStdout().includes(pairingToken), false);

    assert.equal(requestCount, 0, 'No HTTP requests should be sent for non-Agent-Grant tokens');
  } finally {
    await new Promise<void>((resolve) => countingServer.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('forward-compatible task.list and worktree.* handle unsupported (5), ungranted (4), and granted (0) paths', async () => {
  type StubMode = 'unsupported' | 'ungranted' | 'granted';
  let mode: StubMode = 'unsupported';
  const recordedRequests: Array<{ operationId: string; targetId?: string; params?: Record<string, unknown> }> = [];

  const stubServer = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as {
        operationId: string;
        targetId?: string;
        params?: Record<string, unknown>;
      };
      recordedRequests.push(body);
      if (mode === 'unsupported') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown_operation: ${body.operationId}`, code: 'unknown_operation' }));
        return;
      }
      if (mode === 'ungranted') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: `operation_not_granted: ${body.operationId}`,
            code: 'operation_not_granted',
            auditId: 'aud-stub-deny',
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          operationId: body.operationId,
          decision: 'allow',
          outcome: 'succeeded',
          auditId: 'aud-stub-ok',
          result: { echoed: body },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const addr = stubServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const stubToken = ['qag', 'stub', 'test', '0000'].join('_');
  const env: NodeJS.ProcessEnv = {
    QUEST_URL: `http://127.0.0.1:${addr.port}`,
    QUEST_AGENT_TOKEN: stubToken,
  };

  try {
    // 1. Unsupported daemon -> exit 5 + quest ops hint
    mode = 'unsupported';
    const unsupTaskList = createCapturedIo({ env });
    assert.equal(await runCli(['task', 'list', '--project', 'proj-1', '--status', 'todo', '--json'], unsupTaskList.io), EXIT_CODES.NOT_FOUND);
    const unsupTaskJson = JSON.parse(unsupTaskList.getStdout()) as { code: string; hint?: string };
    assert.equal(unsupTaskJson.code, 'unknown_operation');
    assert.match(unsupTaskJson.hint ?? '', /quest ops/);

    const unsupWt = createCapturedIo({ env });
    assert.equal(await runCli(['worktree', 'read', 'task-1', '--json'], unsupWt.io), EXIT_CODES.NOT_FOUND);

    // 2. Supported daemon but ungranted -> exit 4
    mode = 'ungranted';
    const ungrTaskList = createCapturedIo({ env });
    assert.equal(await runCli(['task', 'list', '--json'], ungrTaskList.io), EXIT_CODES.FORBIDDEN);
    assert.equal(JSON.parse(ungrTaskList.getStdout()).code, 'operation_not_granted');

    const ungrWt = createCapturedIo({ env });
    assert.equal(await runCli(['worktree', 'read', 'task-1', '--json'], ungrWt.io), EXIT_CODES.FORBIDDEN);

    // 3. Supported daemon and granted -> exit 0 + verify exact wire contract
    mode = 'granted';
    recordedRequests.length = 0;
    const okTaskList = createCapturedIo({ env });
    assert.equal(
      await runCli(['task', 'list', '--project', 'proj-1', '--status', 'in_progress', '--json'], okTaskList.io),
      EXIT_CODES.OK,
    );
    assert.deepEqual(recordedRequests[0], {
      operationId: 'task.list',
      params: { projectId: 'proj-1', status: 'in_progress' },
    });

    const okWtRead = createCapturedIo({ env });
    assert.equal(await runCli(['worktree', 'read', 'task-1', '--json'], okWtRead.io), EXIT_CODES.OK);
    assert.deepEqual(recordedRequests[1], {
      operationId: 'worktree.read',
      targetId: 'task-1',
      params: {},
    });

    const okWtCreate = createCapturedIo({ env });
    assert.equal(
      await runCli(
        ['worktree', 'create', 'task-1', '--branch', 'feat/x', '--base', 'main', '--idempotency-key', 'wt-k1', '--json'],
        okWtCreate.io,
      ),
      EXIT_CODES.OK,
    );
    assert.deepEqual(recordedRequests[2], {
      operationId: 'worktree.create',
      targetId: 'task-1',
      params: { branch: 'feat/x', baseRef: 'main' },
      idempotencyKey: 'wt-k1',
    });

    const okWtArchive = createCapturedIo({ env });
    assert.equal(
      await runCli(['worktree', 'archive', 'task-1', '--idempotency-key', 'wt-k2', '--json'], okWtArchive.io),
      EXIT_CODES.OK,
    );
    assert.deepEqual(recordedRequests[3], {
      operationId: 'worktree.archive',
      targetId: 'task-1',
      params: {},
      idempotencyKey: 'wt-k2',
    });
  } finally {
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
  }
});

test('scrubSecrets redacts raw tokens, bearer headers, and URL credentials', () => {
  const scrubbed = scrubSecrets(
    'Failed Bearer qag_abc12345 at https://alice:secret@example.com/repo with rawtok_999',
    ['rawtok_999'],
  );
  assert.equal(scrubbed.includes('qag_abc12345'), false);
  assert.equal(scrubbed.includes('alice:secret'), false);
  assert.equal(scrubbed.includes('rawtok_999'), false);
});

test('M3.5.5-B2: CLI maps 409 approval_revoked and approval_expired to EXIT_CODES.CONFLICT with actionable hints', async () => {
  let codeToReturn: 'approval_revoked' | 'approval_expired' = 'approval_expired';
  const stubServer = http.createServer((_req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        code: codeToReturn,
        error: `${codeToReturn}: ticket is no longer valid`,
        auditId: 'aud-test-409',
      }),
    );
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = stubServer.address();
  assert.ok(addr && typeof addr === 'object');
  const env: NodeJS.ProcessEnv = {
    QUEST_URL: `http://127.0.0.1:${addr.port}`,
    QUEST_AGENT_TOKEN: 'qag_synth_409_check',
  };
  try {
    codeToReturn = 'approval_expired';
    const expCap = createCapturedIo({ env });
    const expExit = await runCli(
      [
        'task',
        'create',
        '--title',
        'Expired Resume',
        '--description',
        'Test expired resume',
        '--idempotency-key',
        'k-exp',
        '--approval-id',
        'apr-exp-1',
        '--json',
      ],
      expCap.io,
    );
    assert.equal(expExit, EXIT_CODES.CONFLICT);
    const expOut = JSON.parse(expCap.getStdout()) as { code: string; hint?: string };
    assert.equal(expOut.code, 'approval_expired');
    assert.match(expOut.hint ?? '', /24 hours/i);

    codeToReturn = 'approval_revoked';
    const revCap = createCapturedIo({ env });
    const revExit = await runCli(
      [
        'task',
        'create',
        '--title',
        'Revoked Resume',
        '--description',
        'Test revoked resume',
        '--idempotency-key',
        'k-rev',
        '--approval-id',
        'apr-rev-1',
        '--json',
      ],
      revCap.io,
    );
    assert.equal(revExit, EXIT_CODES.CONFLICT);
    const revOut = JSON.parse(revCap.getStdout()) as { code: string; hint?: string };
    assert.equal(revOut.code, 'approval_revoked');
    assert.match(revOut.hint ?? '', /revoked/i);
  } finally {
    await new Promise<void>((resolve) => stubServer.close(() => resolve()));
  }
});

test('real CLI + isolated temporary Daemon E2E from external directory', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'quest-cli-e2e-'));
  const externalWorkdir = path.join(tmpRoot, 'external-workdir');
  const projectDirA = path.join(tmpRoot, 'proj-a');
  const projectDirB = path.join(tmpRoot, 'proj-b');
  await mkdir(externalWorkdir, { recursive: true });
  await mkdir(projectDirA, { recursive: true });
  await mkdir(projectDirB, { recursive: true });

  const daemon = await startIsolatedDaemon(tmpRoot);
  try {
    // 1. Human operator exchanges one-time bootstrap code, creates project + two tasks, issues grants
    const humanSession = await humanJsonRequest<{ sessionId: string; token: string }>(
      daemon.baseUrl,
      'POST',
      '/api/local-bootstrap/exchange',
      undefined,
      { code: daemon.bootstrapCode, label: 'cli-e2e-human' },
    );

    const projectA = await humanJsonRequest<{ id: string; name: string }>(
      daemon.baseUrl,
      'POST',
      '/api/projects',
      humanSession.token,
      { clientMsgId: 'setup-proj-a', rootPath: projectDirA, name: 'Alpha Project' },
    );

    const task1 = await humanJsonRequest<{ id: string; title: string; status: string }>(
      daemon.baseUrl,
      'POST',
      '/api/tasks',
      humanSession.token,
      {
        clientMsgId: 'setup-task-1',
        projectId: projectA.id,
        title: 'Task One',
        description: 'Primary task for CLI E2E',
      },
    );

    const task2 = await humanJsonRequest<{ id: string; title: string }>(
      daemon.baseUrl,
      'POST',
      '/api/tasks',
      humanSession.token,
      {
        clientMsgId: 'setup-task-2',
        projectId: projectA.id,
        title: 'Task Two',
        description: 'Out-of-scope task for scope enforcement test',
      },
    );

    // Quest-scoped Agent Grant (revocable)
    const questGrant = await humanJsonRequest<{ grant: { id: string }; token: string }>(
      daemon.baseUrl,
      'POST',
      '/api/auth/grants',
      humanSession.token,
      {
        label: 'cli-e2e-quest-agent',
        scopeKind: 'quest',
        allowedOperations: [
          'project.list',
          'project.read',
          'project.bind',
          'project.clone',
          'project.rename',
          'task.read_context',
          'task.read_steps',
          'task.update_status',
          'task.update_steps',
          'task.create',
          'agent.list_availability',
        ],
      },
    );

    // Task-scoped Agent Grant (only task1)
    const taskGrant = await humanJsonRequest<{ grant: { id: string }; token: string }>(
      daemon.baseUrl,
      'POST',
      '/api/auth/grants',
      humanSession.token,
      {
        label: 'cli-e2e-task1-agent',
        scopeKind: 'task',
        taskId: task1.id,
        allowedOperations: ['task.read_context', 'task.update_status'],
      },
    );

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QUEST_URL: daemon.baseUrl,
      QUEST_AGENT_TOKEN: questGrant.token,
    };

    // 2. Operation discovery (ops --json) from external directory
    const opsRes = await runBin({
      args: ['ops', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(opsRes.code, EXIT_CODES.OK, opsRes.stderr);
    const opsJson = JSON.parse(opsRes.stdout) as { ok: boolean; data: Array<{ id: string }> };
    assert.equal(opsJson.ok, true);
    assert.ok(opsJson.data.some((o) => o.id === 'project.list'));
    assert.ok(opsJson.data.some((o) => o.id === 'task.create'));

    // 3. Query project & task using --token-file (verifying file-based token auth too)
    const tokenFilePath = path.join(tmpRoot, 'agent.token');
    await writeFile(tokenFilePath, `${questGrant.token}\n`, { mode: 0o600 });
    const envWithoutToken: NodeJS.ProcessEnv = { ...process.env, QUEST_URL: daemon.baseUrl };
    delete envWithoutToken.QUEST_AGENT_TOKEN;

    const projListRes = await runBin({
      args: ['project', 'list', '--token-file', tokenFilePath, '--json'],
      cwd: externalWorkdir,
      env: envWithoutToken,
    });
    assert.equal(projListRes.code, EXIT_CODES.OK, projListRes.stderr);
    const projListJson = JSON.parse(projListRes.stdout) as {
      ok: boolean;
      data: Array<{ id: string; name: string }>;
    };
    assert.equal(projListJson.data.length, 1);
    assert.equal(projListJson.data[0]?.id, projectA.id);

    // 4. Query task context + update status & steps
    const statusRes = await runBin({
      args: ['task', 'status', task1.id, '--status', 'in_progress', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(statusRes.code, EXIT_CODES.OK, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout) as { ok: boolean; data: { status: string } };
    assert.equal(statusJson.data.status, 'in_progress');

    const stepsPayload = JSON.stringify([
      { title: 'Implement CLI', status: 'in_progress' },
      { title: 'Verify E2E', status: 'pending' },
    ]);
    const stepsRes = await runBin({
      args: ['task', 'update-steps', task1.id, '--steps', stepsPayload, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(stepsRes.code, EXIT_CODES.OK, stepsRes.stderr);

    const readStepsRes = await runBin({
      args: ['task', 'steps', task1.id, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(readStepsRes.code, EXIT_CODES.OK, readStepsRes.stderr);
    const readStepsJson = JSON.parse(readStepsRes.stdout) as {
      ok: boolean;
      data: { steps: Array<{ title: string; status: string }> };
    };
    assert.equal(readStepsJson.data.steps.length, 2);
    assert.equal(readStepsJson.data.steps[0]?.title, 'Implement CLI');

    // 5. Capability-driven check for task.list / worktree.read (supports both legacy 6204c09 and newer B-line Daemons)
    const advertisedOps = new Set(opsJson.data.map((o) => o.id));

    // Always verify a genuinely unknown operation returns exit 5 honestly
    const unknownOpRes = await runBin({
      args: ['exec', 'future.unimplemented_op', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(unknownOpRes.code, EXIT_CODES.NOT_FOUND);
    const unknownOpJson = JSON.parse(unknownOpRes.stdout) as { code: string; hint?: string };
    assert.equal(unknownOpJson.code, 'unknown_operation');
    assert.match(unknownOpJson.hint ?? '', /quest ops/);

    const taskListRes = await runBin({
      args: ['task', 'list', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    if (advertisedOps.has('task.list')) {
      // Newer Daemon implements task.list: ungranted questGrant -> exit 4, granted token -> exit 0
      assert.equal(taskListRes.code, EXIT_CODES.FORBIDDEN);
      const taskListGrant = await humanJsonRequest<{ grant: { id: string }; token: string }>(
        daemon.baseUrl,
        'POST',
        '/api/auth/grants',
        humanSession.token,
        {
          label: 'cli-e2e-task-list-agent',
          scopeKind: 'quest',
          allowedOperations: ['task.list'],
        },
      );
      const grantedTaskListRes = await runBin({
        args: ['task', 'list', '--project', projectA.id, '--json'],
        cwd: externalWorkdir,
        env: { ...envWithoutToken, QUEST_AGENT_TOKEN: taskListGrant.token },
      });
      assert.equal(grantedTaskListRes.code, EXIT_CODES.OK, grantedTaskListRes.stderr);
    } else {
      // Legacy Daemon does not implement task.list yet -> exit 5 with quest ops hint
      assert.equal(taskListRes.code, EXIT_CODES.NOT_FOUND);
      const taskListJson = JSON.parse(taskListRes.stdout) as { code: string; hint?: string };
      assert.equal(taskListJson.code, 'unknown_operation');
      assert.match(taskListJson.hint ?? '', /quest ops/);
    }

    const wtReadRes = await runBin({
      args: ['worktree', 'read', task1.id, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    if (advertisedOps.has('worktree.read')) {
      assert.equal(wtReadRes.code, EXIT_CODES.FORBIDDEN);
      const wtReadGrant = await humanJsonRequest<{ grant: { id: string }; token: string }>(
        daemon.baseUrl,
        'POST',
        '/api/auth/grants',
        humanSession.token,
        {
          label: 'cli-e2e-wt-read-agent',
          scopeKind: 'task',
          taskId: task1.id,
          allowedOperations: ['worktree.read'],
        },
      );
      const grantedWtReadRes = await runBin({
        args: ['worktree', 'read', task1.id, '--json'],
        cwd: externalWorkdir,
        env: { ...envWithoutToken, QUEST_AGENT_TOKEN: wtReadGrant.token },
      });
      assert.equal(grantedWtReadRes.code, EXIT_CODES.OK, grantedWtReadRes.stderr);
    } else {
      assert.equal(wtReadRes.code, EXIT_CODES.NOT_FOUND);
    }

    // 6. Approval flow: submit task.create -> exit 10 + receipt -> tamper fails (exit 6) -> human approves -> resume succeeds (exit 0) -> retry deduplicates
    const receiptFile = path.join(externalWorkdir, 'pending-task-create.json');
    const idemKey = 'e2e-task-create-001';
    const createPendingRes = await runBin({
      args: [
        'task',
        'create',
        '--title',
        'Approved CLI Task',
        '--description',
        'Created via CLI approval flow',
        '--project',
        projectA.id,
        '--idempotency-key',
        idemKey,
        '--save-request',
        receiptFile,
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(createPendingRes.code, EXIT_CODES.PENDING_APPROVAL, createPendingRes.stderr);
    const pendingJson = JSON.parse(createPendingRes.stdout) as {
      ok: boolean;
      status: string;
      approval: { id: string; status: string };
      idempotencyKey: string;
    };
    assert.equal(pendingJson.ok, false);
    assert.equal(pendingJson.status, 'pending_approval');
    assert.equal(pendingJson.idempotencyKey, idemKey);
    const approvalId = pendingJson.approval.id;

    // Verify receipt file contains no secrets
    const receiptRaw = await readFile(receiptFile, 'utf8');
    assert.equal(receiptRaw.includes(questGrant.token), false);

    // Human approves ticket
    await humanJsonRequest(
      daemon.baseUrl,
      'POST',
      `/api/operation-approvals/${encodeURIComponent(approvalId)}/resolve`,
      humanSession.token,
      { approved: true, note: 'Approved in E2E test' },
    );

    // Parameter tamper attempt must be rejected (exit 6)
    const tamperRes = await runBin({
      args: [
        'task',
        'create',
        '--title',
        'TAMPERED TITLE',
        '--description',
        'Created via CLI approval flow',
        '--project',
        projectA.id,
        '--idempotency-key',
        idemKey,
        '--approval-id',
        approvalId,
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(tamperRes.code, EXIT_CODES.CONFLICT);
    const tamperJson = JSON.parse(tamperRes.stdout) as { code: string };
    assert.equal(tamperJson.code, 'approval_params_mismatch');

    // Safe resume using saved receipt succeeds (exit 0)
    const resumeRes = await runBin({
      args: ['resume', receiptFile, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(resumeRes.code, EXIT_CODES.OK, resumeRes.stderr);
    const resumeJson = JSON.parse(resumeRes.stdout) as {
      ok: boolean;
      status: string;
      data: { id: string; title: string };
    };
    assert.equal(resumeJson.ok, true);
    assert.equal(resumeJson.status, 'succeeded');
    assert.equal(resumeJson.data.title, 'Approved CLI Task');

    // Re-running resume with same receipt deduplicates without creating a duplicate task
    const dedupRes = await runBin({
      args: ['resume', receiptFile, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(dedupRes.code, EXIT_CODES.OK, dedupRes.stderr);
    const dedupJson = JSON.parse(dedupRes.stdout) as {
      ok: boolean;
      status: string;
      deduplicated: boolean;
      data: { id: string };
    };
    assert.equal(dedupJson.deduplicated, true);
    assert.equal(dedupJson.data.id, resumeJson.data.id);

    // 7. Rejection flow: project.bind -> exit 10 -> human rejects -> retry returns exit 6 (approval_rejected)
    const bindPendingRes = await runBin({
      args: [
        'project',
        'bind',
        '--path',
        projectDirB,
        '--name',
        'Rejected Project',
        '--idempotency-key',
        'e2e-bind-reject-001',
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(bindPendingRes.code, EXIT_CODES.PENDING_APPROVAL);
    const bindPendingJson = JSON.parse(bindPendingRes.stdout) as {
      approval: { id: string };
    };

    await humanJsonRequest(
      daemon.baseUrl,
      'POST',
      `/api/operation-approvals/${encodeURIComponent(bindPendingJson.approval.id)}/resolve`,
      humanSession.token,
      { approved: false, note: 'Rejected in E2E test' },
    );

    const bindRejectedRes = await runBin({
      args: [
        'project',
        'bind',
        '--path',
        projectDirB,
        '--name',
        'Rejected Project',
        '--idempotency-key',
        'e2e-bind-reject-001',
        '--approval-id',
        bindPendingJson.approval.id,
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(bindRejectedRes.code, EXIT_CODES.CONFLICT);
    const bindRejectedJson = JSON.parse(bindRejectedRes.stdout) as { code: string };
    assert.equal(bindRejectedJson.code, 'approval_rejected');

    // 8. Privilege escalation & out-of-scope checks -> exit 4
    const humanOnlyRes = await runBin({
      args: ['exec', 'auth.manage_grants', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(humanOnlyRes.code, EXIT_CODES.FORBIDDEN);
    const humanOnlyJson = JSON.parse(humanOnlyRes.stdout) as { code: string };
    assert.equal(humanOnlyJson.code, 'human_only_operation');

    const crossTaskRes = await runBin({
      args: ['task', 'context', task2.id, '--token-stdin', '--json'],
      cwd: externalWorkdir,
      env: envWithoutToken,
      stdinText: `${taskGrant.token}\n`,
    });
    assert.equal(crossTaskRes.code, EXIT_CODES.FORBIDDEN);
    const crossTaskJson = JSON.parse(crossTaskRes.stdout) as { code: string };
    assert.equal(crossTaskJson.code, 'cross_task_scope_denied');

    // 8b. B1 real-path regression: project bind (--path .) & project clone (--path checkout) with --save-request
    const bindDirC = path.join(tmpRoot, 'proj-c');
    await mkdir(bindDirC, { recursive: true });
    const bindReceiptFile = path.join(externalWorkdir, 'bind-receipt.json');
    const bindSaveRes = await runBin({
      args: ['project', 'bind', '--path', '.', '--save-request', bindReceiptFile, '--json'],
      cwd: bindDirC,
      env: baseEnv,
    });
    assert.equal(bindSaveRes.code, EXIT_CODES.PENDING_APPROVAL, bindSaveRes.stderr);
    const bindSaveJson = JSON.parse(bindSaveRes.stdout) as {
      status: string;
      idempotencyKey: string;
      approval: { id: string };
      resume: { savedRequestPath?: string };
    };
    assert.equal(bindSaveJson.status, 'pending_approval');
    assert.equal(bindSaveJson.resume.savedRequestPath, bindReceiptFile);

    await humanJsonRequest(
      daemon.baseUrl,
      'POST',
      `/api/operation-approvals/${encodeURIComponent(bindSaveJson.approval.id)}/resolve`,
      humanSession.token,
      { approved: true, note: 'Approve project.bind receipt resume' },
    );
    const bindResumeRes = await runBin({
      args: ['resume', bindReceiptFile, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(bindResumeRes.code, EXIT_CODES.OK, bindResumeRes.stderr);
    const bindResumeJson = JSON.parse(bindResumeRes.stdout) as {
      ok: boolean;
      data: { rootPath: string };
    };
    assert.equal(bindResumeJson.ok, true);

    const cloneReceiptFile = path.join(externalWorkdir, 'clone-receipt.json');
    const cloneSaveRes = await runBin({
      args: [
        'project',
        'clone',
        '--remote',
        'https://example.invalid/repo.git',
        '--path',
        'checkout',
        '--save-request',
        cloneReceiptFile,
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(cloneSaveRes.code, EXIT_CODES.PENDING_APPROVAL, cloneSaveRes.stderr);
    const cloneSaveJson = JSON.parse(cloneSaveRes.stdout) as {
      status: string;
      resume: { savedRequestPath?: string };
    };
    assert.equal(cloneSaveJson.status, 'pending_approval');
    assert.equal(cloneSaveJson.resume.savedRequestPath, cloneReceiptFile);

    // B1: pre-flight blocks overwriting existing non-receipt file and symlinks without creating pending tickets
    const pendingBeforePreflight = await humanJsonRequest<Array<{ id: string }>>(
      daemon.baseUrl,
      'GET',
      '/api/operation-approvals?status=pending',
      humanSession.token,
    );
    const nonReceiptFile = path.join(externalWorkdir, 'keep-me.txt');
    await writeFile(nonReceiptFile, 'important user file\n', 'utf8');
    const overwriteAttempt = await runBin({
      args: ['project', 'bind', '--path', projectDirB, '--save-request', nonReceiptFile, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(overwriteAttempt.code, EXIT_CODES.USAGE);
    assert.equal(JSON.parse(overwriteAttempt.stdout).code, 'receipt_target_exists_non_receipt');
    assert.equal(await readFile(nonReceiptFile, 'utf8'), 'important user file\n');

    const symlinkReceipt = path.join(externalWorkdir, 'symlink-receipt.json');
    await symlink(nonReceiptFile, symlinkReceipt);
    const symlinkAttempt = await runBin({
      args: ['project', 'bind', '--path', projectDirB, '--save-request', symlinkReceipt, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(symlinkAttempt.code, EXIT_CODES.USAGE);
    assert.equal(JSON.parse(symlinkAttempt.stdout).code, 'receipt_target_symlink_forbidden');
    assert.equal(await readFile(nonReceiptFile, 'utf8'), 'important user file\n');

    // 8c. B2 real-path regression: sensitive value in params-file is rejected pre-flight with no leak or ticket
    const leakyParamsFile = path.join(externalWorkdir, 'leaky-params.json');
    const leakyReceiptFile = path.join(externalWorkdir, 'leaky-receipt.json');
    await writeFile(
      leakyParamsFile,
      JSON.stringify({ title: 'Leaky Task', description: 'Bearer SYNTHETIC_CLI_NOTE' }),
      'utf8',
    );
    const leakyRes = await runBin({
      args: [
        'exec',
        'task.create',
        '--params-file',
        leakyParamsFile,
        '--save-request',
        leakyReceiptFile,
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(leakyRes.code, EXIT_CODES.USAGE);
    assert.equal(JSON.parse(leakyRes.stdout).code, 'sensitive_param_forbidden');
    assert.equal(leakyRes.stdout.includes('SYNTHETIC_CLI_NOTE'), false);
    assert.equal(leakyRes.stderr.includes('SYNTHETIC_CLI_NOTE'), false);
    await assert.rejects(() => access(leakyReceiptFile));

    const pendingAfterPreflight = await humanJsonRequest<Array<{ id: string }>>(
      daemon.baseUrl,
      'GET',
      '/api/operation-approvals?status=pending',
      humanSession.token,
    );
    assert.equal(
      pendingAfterPreflight.length,
      pendingBeforePreflight.length,
      'Pre-flight rejections must not create server-side pending approval tickets',
    );

    // 8d. B3 real-path regression: real human session token (qhs_) is rejected across all 3 token sources
    const humanFile = path.join(tmpRoot, 'real-human.token');
    await writeFile(humanFile, `${humanSession.token}\n`, { mode: 0o600 });
    const humanEnvRes = await runBin({
      args: ['project', 'list', '--json'],
      cwd: externalWorkdir,
      env: { ...envWithoutToken, QUEST_AGENT_TOKEN: humanSession.token },
    });
    assert.equal(humanEnvRes.code, EXIT_CODES.AUTH);
    assert.equal(JSON.parse(humanEnvRes.stdout).code, 'human_session_token_forbidden');
    assert.equal(humanEnvRes.stdout.includes(humanSession.token), false);

    const humanFileRes = await runBin({
      args: ['project', 'list', '--token-file', humanFile, '--json'],
      cwd: externalWorkdir,
      env: envWithoutToken,
    });
    assert.equal(humanFileRes.code, EXIT_CODES.AUTH);
    assert.equal(JSON.parse(humanFileRes.stdout).code, 'human_session_token_forbidden');

    const humanStdinRes = await runBin({
      args: ['project', 'list', '--token-stdin', '--json'],
      cwd: externalWorkdir,
      env: envWithoutToken,
      stdinText: `${humanSession.token}\n`,
    });
    assert.equal(humanStdinRes.code, EXIT_CODES.AUTH);
    assert.equal(JSON.parse(humanStdinRes.stdout).code, 'human_session_token_forbidden');

    // 9. Grant revocation -> exit 3 (401 unauthorized)
    // 8e. M3.5.5-B2: CLI resume rejects revoked approval (exit 6, approval_revoked) and allows re-apply with new key
    const revokeReceiptFile = path.join(externalWorkdir, 'revoke-receipt.json');
    const revokePendingRes = await runBin({
      args: [
        'task',
        'create',
        '--title',
        'Revoked CLI Task',
        '--description',
        'Will be revoked before resume',
        '--project',
        projectA.id,
        '--idempotency-key',
        'e2e-revoke-001',
        '--save-request',
        revokeReceiptFile,
        '--json',
      ],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(revokePendingRes.code, EXIT_CODES.PENDING_APPROVAL, revokePendingRes.stderr);
    const revokePendingJson = JSON.parse(revokePendingRes.stdout) as { approval: { id: string } };
    await humanJsonRequest(
      daemon.baseUrl,
      'POST',
      `/api/operation-approvals/${encodeURIComponent(revokePendingJson.approval.id)}/resolve`,
      humanSession.token,
      { approved: true, note: 'Approve before revoke' },
    );
    await humanJsonRequest(
      daemon.baseUrl,
      'POST',
      `/api/operation-approvals/${encodeURIComponent(revokePendingJson.approval.id)}/revoke`,
      humanSession.token,
      { note: 'Revoke before CLI resume' },
    );
    const resumeRevokedRes = await runBin({
      args: ['resume', revokeReceiptFile, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(resumeRevokedRes.code, EXIT_CODES.CONFLICT, resumeRevokedRes.stderr);
    const resumeRevokedJson = JSON.parse(resumeRevokedRes.stdout) as { code: string; hint?: string };
    assert.equal(resumeRevokedJson.code, 'approval_revoked');
    assert.match(resumeRevokedJson.hint ?? '', /revoked/i);

    // 9. Grant revocation -> exit 3 (401 unauthorized)
    await humanJsonRequest(
      daemon.baseUrl,
      'DELETE',
      `/api/auth/grants/${encodeURIComponent(questGrant.grant.id)}`,
      humanSession.token,
    );

    const revokedRes = await runBin({
      args: ['project', 'list', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(revokedRes.code, EXIT_CODES.AUTH);
    const revokedJson = JSON.parse(revokedRes.stdout) as { code: string };
    assert.equal(revokedJson.code, 'unauthorized');
  } finally {
    await daemon.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
