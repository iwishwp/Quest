import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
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
      (err: unknown) => (err as { code?: string }).code === 'receipt_sensitive_field_forbidden',
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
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

    // 5. Forward-compatible unsupported operations (task.list, worktree.read) report honestly (exit 5)
    const taskListRes = await runBin({
      args: ['task', 'list', '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(taskListRes.code, EXIT_CODES.NOT_FOUND);
    const taskListJson = JSON.parse(taskListRes.stdout) as { code: string; hint?: string };
    assert.equal(taskListJson.code, 'unknown_operation');
    assert.match(taskListJson.hint ?? '', /quest ops/);

    const wtReadRes = await runBin({
      args: ['worktree', 'read', task1.id, '--json'],
      cwd: externalWorkdir,
      env: baseEnv,
    });
    assert.equal(wtReadRes.code, EXIT_CODES.NOT_FOUND);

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
