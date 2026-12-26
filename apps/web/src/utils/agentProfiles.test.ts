import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AgentAvailability,
  AgentRole,
  AgentSession,
  ExecuteOperationInput,
  ExecuteOperationResponse,
  Task,
} from '@quest/protocol';
import {
  classifyProfileError,
  createAgentProfile,
  getBaseAgentLabel,
  getDistinctBaseAgentLabel,
  listAgentProfiles,
  mergeProfileIntoRoles,
  resolveAvailabilityForMember,
  resolveTaskMemberName,
  resolveTaskMemberRuntimeKind,
  updateAgentProfile,
  type AgentProfile,
  type ProfileOperationClient,
  type TaskWithMemberProfiles,
} from './agentProfiles';

function makeClient(
  handler: (input: ExecuteOperationInput) => Promise<ExecuteOperationResponse<unknown>>,
): { client: ProfileOperationClient; calls: ExecuteOperationInput[] } {
  const calls: ExecuteOperationInput[] = [];
  const client: ProfileOperationClient = {
    async executeOperation<T = unknown>(
      input: ExecuteOperationInput,
    ): Promise<ExecuteOperationResponse<T>> {
      calls.push(input);
      return (await handler(input)) as ExecuteOperationResponse<T>;
    },
  };
  return { client, calls };
}

test('listAgentProfiles calls profile.list and validates response shape', async () => {
  const profiles: AgentProfile[] = [
    { id: 'role-agy-coder', name: '公输', runtimeKind: 'acp', revision: 1 },
    { id: 'role-codex', name: '明鉴', runtimeKind: 'codex', revision: 2 },
  ];
  const { client, calls } = makeClient(async (input) => ({
    operationId: input.operationId,
    decision: 'allow',
    outcome: 'succeeded',
    result: profiles,
    auditId: 'aud-1',
  }));

  const result = await listAgentProfiles(client);
  assert.deepEqual(result, profiles);
  assert.equal(calls.length, 1);
  assert.equal(String(calls[0].operationId), 'profile.list');
});

test('createAgentProfile and updateAgentProfile send agreed params, targetId, and idempotencyKey', async () => {
  const created: AgentProfile = {
    id: 'profile-gongshu',
    name: '公输',
    runtimeKind: 'acp',
    revision: 1,
  };
  const updated: AgentProfile = {
    id: 'profile-gongshu',
    name: '公输',
    runtimeKind: 'codex',
    revision: 2,
  };
  const { client, calls } = makeClient(async (input) => ({
    operationId: input.operationId,
    decision: 'allow',
    outcome: 'succeeded',
    result: String(input.operationId) === 'profile.create' ? created : updated,
    auditId: 'aud-2',
  }));

  const resCreate = await createAgentProfile(client, {
    name: '  公输  ',
    runtimeKind: 'acp',
    idempotencyKey: 'idem-create-1',
  });
  assert.deepEqual(resCreate, created);
  assert.equal(String(calls[0].operationId), 'profile.create');
  assert.deepEqual(calls[0].params, { name: '公输', runtimeKind: 'acp' });
  assert.equal(calls[0].idempotencyKey, 'idem-create-1');

  const resUpdate = await updateAgentProfile(client, {
    id: 'profile-gongshu',
    name: '公输',
    runtimeKind: 'codex',
    expectedRevision: 1,
    idempotencyKey: 'idem-update-1',
  });
  assert.deepEqual(resUpdate, updated);
  assert.equal(String(calls[1].operationId), 'profile.update');
  assert.equal(calls[1].targetId, 'profile-gongshu');
  assert.deepEqual(calls[1].params, {
    name: '公输',
    runtimeKind: 'codex',
    expectedRevision: 1,
  });
  assert.equal(calls[1].idempotencyKey, 'idem-update-1');
});

test('classifyProfileError distinguishes 409 conflict, unsupported old backend, and forbidden', () => {
  const conflict = classifyProfileError(
    new Error('Quest API POST /api/operations/execute failed (409): {"error":"revision mismatch"}'),
  );
  assert.equal(conflict.kind, 'conflict');
  assert.equal(conflict.status, 409);

  const unsupported = classifyProfileError(
    new Error('Quest API POST /api/operations/execute failed (400): {"error":"Unknown operation: profile.list"}'),
  );
  assert.equal(unsupported.kind, 'unsupported');

  const forbidden = classifyProfileError(
    new Error('Quest API POST /api/operations/execute failed (403): {"error":"Human only"}'),
  );
  assert.equal(forbidden.kind, 'forbidden');
});

test('existing task with memberProfiles stays pinned after global profile switches BaseAgent and name', () => {
  const globalRolesAfterSwitch: AgentRole[] = [
    {
      id: 'role-agy-coder',
      name: '公输·新版',
      runtimeKind: 'codex',
      command: 'codex',
      args: [],
    },
    {
      id: 'role-codex',
      name: '明鉴',
      runtimeKind: 'codex',
      command: 'codex',
      args: [],
    },
  ];

  const existingTask: TaskWithMemberProfiles = {
    id: 'task-old',
    code: 'T-001',
    tags: ['需求'],
    title: '旧任务',
    description: '',
    status: 'in_progress',
    participants: [
      { type: 'agent_role', id: 'role-agy-coder', name: '公输', responsibility: '开发' },
    ],
    memberProfiles: [
      { id: 'role-agy-coder', name: '公输', runtimeKind: 'acp', revision: 1 },
    ],
    steps: [],
    artifacts: [],
    createdAt: 1,
    updatedAt: 1,
  };

  const oldSessions: AgentSession[] = [
    {
      id: 'sess-1',
      taskId: 'task-old',
      roleId: 'role-agy-coder',
      roleName: '公输',
      runtimeKind: 'acp',
      model: 'gemini-2.5-pro',
      responsibility: '开发',
      externalSessionId: 'acp-thread-1',
      status: 'idle',
      updatedAt: 1,
    },
  ];

  assert.equal(
    resolveTaskMemberRuntimeKind('role-agy-coder', {
      task: existingTask,
      sessions: oldSessions,
      roles: globalRolesAfterSwitch,
    }),
    'acp',
  );
  assert.equal(
    resolveTaskMemberName('role-agy-coder', '公输', {
      task: existingTask,
      sessions: oldSessions,
      roles: globalRolesAfterSwitch,
      preserveCustomFallback: true,
    }),
    '公输',
  );

  // New task without pinned memberProfiles uses global roles (switched to codex & new name)
  const newTask: Task = {
    id: 'task-new',
    code: 'T-002',
    tags: ['需求'],
    title: '新任务',
    description: '',
    status: 'todo',
    participants: [],
    steps: [],
    artifacts: [],
    createdAt: 2,
    updatedAt: 2,
  };
  assert.equal(
    resolveTaskMemberRuntimeKind('role-agy-coder', {
      task: newTask,
      sessions: [],
      roles: globalRolesAfterSwitch,
    }),
    'codex',
  );
  assert.equal(
    resolveTaskMemberName('role-agy-coder', '', {
      task: newTask,
      sessions: [],
      roles: globalRolesAfterSwitch,
    }),
    '公输·新版',
  );
});

test('legacy task without memberProfiles falls back to session runtimeKind and global roles', () => {
  const globalRoles: AgentRole[] = [
    {
      id: 'role-agy-coder',
      name: '公输',
      runtimeKind: 'codex',
      command: 'codex',
      args: [],
    },
  ];
  const legacyTask: Task = {
    id: 'task-legacy',
    code: 'T-000',
    tags: [],
    title: '历史任务',
    description: '',
    status: 'done',
    participants: [{ type: 'agent_role', id: 'role-agy-coder', name: 'Quest Coder (agy)' }],
    steps: [],
    artifacts: [],
    createdAt: 0,
    updatedAt: 0,
  };
  const legacySessions: AgentSession[] = [
    {
      id: 'sess-legacy',
      taskId: 'task-legacy',
      roleId: 'role-agy-coder',
      roleName: 'Quest Coder (agy)',
      runtimeKind: 'acp',
      status: 'done',
      updatedAt: 0,
    },
  ];

  // Runtime falls back to session.runtimeKind (acp), preserving historical execution runtime
  assert.equal(
    resolveTaskMemberRuntimeKind('role-agy-coder', {
      task: legacyTask,
      sessions: legacySessions,
      roles: globalRoles,
    }),
    'acp',
  );
  // Legacy default name maps to current role name
  assert.equal(
    resolveTaskMemberName('role-agy-coder', 'Quest Coder (agy)', {
      task: legacyTask,
      sessions: legacySessions,
      roles: globalRoles,
      preserveCustomFallback: true,
    }),
    '公输',
  );
});

test('resolveAvailabilityForMember matches pinned runtimeKind when profile switched globally', () => {
  const availability: AgentAvailability[] = [
    {
      roleId: 'role-agy-coder',
      roleName: '公输',
      runtimeKind: 'codex',
      command: 'codex',
      status: 'available',
      detail: 'Codex ready',
      checkedAt: 100,
    },
    {
      roleId: 'role-acp-other',
      roleName: 'Antigravity',
      runtimeKind: 'acp',
      command: 'agy',
      status: 'unverified',
      detail: 'ACP unverified',
      checkedAt: 100,
    },
  ];

  const pinnedAvail = resolveAvailabilityForMember('role-agy-coder', 'acp', availability);
  assert.equal(pinnedAvail?.runtimeKind, 'acp');
  assert.equal(pinnedAvail?.status, 'unverified');

  const globalAvail = resolveAvailabilityForMember('role-agy-coder', 'codex', availability);
  assert.equal(globalAvail?.runtimeKind, 'codex');
  assert.equal(globalAvail?.status, 'available');
});

test('distinguishes identity name from BaseAgent label and merges profile into roles', () => {
  assert.equal(getBaseAgentLabel('codex'), 'Codex');
  assert.equal(getBaseAgentLabel('acp'), 'Antigravity');
  assert.equal(getBaseAgentLabel('pi-rpc'), 'Pi');
  assert.equal(getDistinctBaseAgentLabel('公输', 'codex'), 'Codex');
  assert.equal(getDistinctBaseAgentLabel('Codex', 'codex'), undefined);

  const merged = mergeProfileIntoRoles(
    [{ id: 'role-agy-coder', name: '公输', runtimeKind: 'acp', command: 'agy', args: [] }],
    { id: 'role-agy-coder', name: '公输', runtimeKind: 'codex', revision: 2 },
  );
  assert.equal(merged[0].runtimeKind, 'codex');
});
