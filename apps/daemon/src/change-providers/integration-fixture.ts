import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QuestClient } from '@quest/client';
import type { ChangeRef } from '@quest/protocol';
import { probeAgentAvailability } from '../runtime/availability.js';
import { startDaemonServer } from '../server.js';
import { QuestStore } from '../store.js';
import type { ChangeBroker } from './access.js';
import { fixture } from './platform-fixture.js';

export async function integrationFixture(kind: ChangeRef['provider'], pollMs = 30_000, enabled = true, writeTimeoutMs?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest 联调 '));
  const executorProfileId = 'role-codex';
  const platform = fixture(kind, executorProfileId, 'https://gitlab.com');
  const { repository, number } = platform.ref;
  const remoteUrl = 'https://' + kind + '.com/' + repository;
  const url = remoteUrl + (kind === 'github' ? '/pull/' : '/-/merge_requests/') + number;
  let taskId: string | undefined;
  let projectId: string | undefined;
  const broker: ChangeBroker = {
    pollMs, writeTimeoutMs,
    resolve(scope) {
      if (!taskId || scope.taskId !== taskId || scope.projectId !== projectId ||
          scope.ref.repository !== repository || scope.ref.provider !== kind || scope.ref.number !== number ||
          scope.executorProfileId !== executorProfileId) return;
      return { bindingId: 'installation', humanLogin: 'person', binding: platform.config };
    },
  };

  async function boot() {
    const store = new QuestStore({ dbPath: path.join(dir, 'test.db') });
    const server = await startDaemonServer({
      store, port: 0, credentialsPath: path.join(dir, 'synthetic.json'), changeBroker: enabled ? broker : undefined,
      probeAvailability: role => probeAgentAvailability(role, { cwd: dir, env: { PATH: dir, HOME: dir } }),
    });
    const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    return { server, store, client, async close() {
      client.disconnect();
      await server.close();
      store.close();
    } };
  }

  let current = await boot();
  async function close() {
    await current.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  try {
    const { client, store } = current;
    projectId = store.createProject({ name: '测试项目', rootPath: dir, isGitRepo: true, remoteUrl }).project.id;
    const create = (title: string) => client.createTask({
      title, description: '联调', projectId, cwd: dir, members: [{ roleId: executorProfileId }],
    });
    const task = await create('测试任务A');
    taskId = task.id;
    const original = store.getProfile(executorProfileId)!;
    await client.updateProfile(executorProfileId, {
      name: '改名后的执行者', runtimeKind: original.runtimeKind, expectedRevision: original.revision,
    });
    const other = await create('测试任务B');
    const input = { taskId, executorProfileId, url, clientMsgId: 'track' };
    return {
      ...current, ...platform, input, original, other, close, broker,
      async restart() {
        await current.close();
        current = await boot();
        return current;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
