// node scripts/probe-control.mjs codex|claude [--live]
// --live waits for generated text before steering. Both modes may use account quota.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const provider = process.argv[2];
const live = process.argv.includes('--live');
const prompt = 'Without tools, write 500 numbered lines about trees, one per line.';
const steer = 'Change topic to oceans. Start with OCEAN and write 500 lines.';
const resume = 'Without tools reply with only READY.';
const cwd = await mkdtemp(join(tmpdir(), 'quest-probe-'));
const start = performance.now();
const log = (...args) => console.log(Math.round(performance.now() - start), 'ms', ...args);
const deadline = Promise.withResolvers();
const timeout = setTimeout(() => deadline.reject(Error('Probe timeout')), live ? 60000 : 8000);
let close = async () => {};
let stopped = false;
try {
  if (provider === 'codex') await Promise.race([codex(), deadline.promise]);
  else if (provider === 'claude') await Promise.race([claude(), deadline.promise]);
  else throw Error('Choose codex or claude');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  stopped = true;
  await close();
  clearTimeout(timeout);
  await rm(cwd, { recursive: true, force: true });
}

async function codex() {
  const child = spawn('codex', ['app-server'], { cwd, env: live ? { ...process.env, CODEX_SQLITE_HOME: cwd } : { ...process.env, CODEX_HOME: cwd }, stdio: ['pipe', 'pipe', live ? 'inherit' : 'ignore'] });
  close = async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      child.stdin.end();
      const force = setTimeout(() => child.kill('SIGKILL'), 1500);
      await exit;
      clearTimeout(force);
    }
  };
  const pending = new Map();
  let id = 0;
  const send = data => child.stdin.write(JSON.stringify(data) + '\n');
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      send({ id, method, params });
    });
  }
  const done = Promise.withResolvers();
  done.promise.catch(() => {});
  let phase = 'initial', threadId, turnId, output = '';
  async function control() {
    phase = 'steering';
    log('steer sent');
    await rpc('turn/steer', { threadId, expectedTurnId: turnId, input: input(steer) });
    log('steer accepted');
    if (!live || output.includes('OCEAN')) interrupt();
    else phase = 'waiting';
  }
  function interrupt() {
    phase = 'interrupting';
    log('interrupt sent');
    rpc('turn/interrupt', { threadId, turnId }).then(() => log('interrupt accepted'), done.reject);
  }
  const input = text => [{ type: 'text', text, text_elements: [] }];
  child.on('exit', () => {
    for (const p of pending.values()) p.reject(Error('Server exited'));
    if (!stopped) done.reject(Error('Server exited'));
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const m = JSON.parse(line);
    if (!m.method) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(Error(m.error.message));
      else p?.resolve(m.result);
      return;
    }
    if (m.id != null) return send({ id: m.id, error: { code: -32601, message: 'Unsupported' } });
    const params = m.params;
    if (m.method === 'error') log(params.error?.message);
    if (m.method === 'turn/started' && phase === 'initial') {
      turnId = params.turn.id;
      log('turn started');
      if (!live) control().catch(done.reject);
    }
    if (m.method === 'item/agentMessage/delta') {
      output += params.delta;
      if (phase === 'initial' && turnId) control().catch(done.reject);
      if (phase === 'waiting' && output.includes('OCEAN')) interrupt();
    }
    if (m.method === 'turn/completed') {
      const status = params.turn.status;
      log('terminal', status, params.turn.error?.message ?? '');
      if (phase === 'interrupting' && status === 'interrupted') {
        if (!live) return done.resolve();
        phase = 'resume';
        output = '';
        rpc('turn/start', { threadId, input: input(resume) }).catch(done.reject);
      } else if (phase === 'resume' && status === 'completed' && output.includes('READY')) {
        log('resume verified');
        done.resolve();
      } else done.reject(Error('Unexpected terminal state'));
    }
  });
  await rpc('initialize', { clientInfo: { name: 'quest_probe', version: '1' } });
  send({ method: 'initialized' });
  threadId = (await rpc('thread/start', { cwd, model: 'gpt-6-luna', ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' })).thread.id;
  await rpc('turn/start', { threadId, input: input(prompt) });
  await done.promise;
}

async function claude() {
  const { query } = await import(process.env.QUEST_SDK || '@anthropic-ai/claude-agent-sdk');
  const queue = [];
  let wake, phase = 'initial', output = '';
  function push(content, extra = {}) {
    queue.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...extra });
    wake?.();
  }
  async function* messages() {
    while (!stopped) {
      if (!queue.length) await new Promise(resolve => { wake = resolve; });
      if (queue.length) yield queue.shift();
    }
  }
  const q = query({ prompt: messages(), options: {
    cwd, extraArgs: live ? {} : { bare: null }, stderr: s => { if (process.env.QUEST_DEBUG) console.error(s.slice(0,200)); }, tools: [], strictMcpConfig: true, persistSession: false,
    includePartialMessages: true, pathToClaudeCodeExecutable: process.env.QUEST_CLAUDE,
  } });
  close = async () => { wake?.(); q.close(); };
  const init = q.initializationResult();
  init.catch(deadline.reject);
  log('query created');
  push(prompt);
  let receipt;
  function interrupt() {
    phase = 'interrupting';
    log('interrupt sent');
    receipt = q.interrupt().then(r => log('interrupt ack', Object.keys(r ?? {})));
    receipt.catch(deadline.reject);
  }
  function control() {
    phase = 'steering';
    log('steer queued');
    push(steer, { priority: 'now', origin: { kind: 'human' } });
    if (!live) interrupt();
  }
  if (!live) init.then(() => { log('initialized'); if (!stopped) control(); }).catch(() => {});
  for await (const m of q) {
    if (m.type === 'system') log(m.type, m.subtype);
    if (m.type === 'assistant' && m.error) { await receipt; throw Error(m.error); }
    if (m.type === 'stream_event' && m.event.delta?.text) {
      output += m.event.delta.text;
      if (phase === 'initial') control();
      else if (phase === 'steering' && output.includes('OCEAN')) interrupt();
    }
    if (m.type !== 'result') continue;
    log('result', m.subtype, phase);
    if (phase === 'steering' && m.subtype === 'error_during_execution') continue;
    if (phase === 'interrupting' && m.subtype === 'error_during_execution') {
      await receipt;
      if (!live) return;
      phase = 'resume';
      push(resume);
    } else if (phase === 'resume' && m.result?.trim() === 'READY') return log('resume verified');
    else throw Error('Unexpected result');
  }
  throw Error('Session ended early');
}
