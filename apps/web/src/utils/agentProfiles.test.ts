import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AgentAvailability,
  AgentGroup,
  AgentProfile,
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  CreateAgentProfileInput,
  Task,
  UpdateAgentProfileInput,
} from '@quest/protocol';
import {
  classifyProfileError,
  createAgentProfile,
  findDuplicateBaseAgents,
  getBaseAgentLabel,
  getDistinctBaseAgentLabel,
  getRoleModelCacheKey,
  listAgentProfiles,
  mergeProfileIntoRoles,
  resolveAvailabilityForMember,
  resolveTaskMemberName,
  resolveTaskMemberRuntimeKind,
  sanitizeMembersForCatalogs,
  updateAgentProfile,
  upsertProfileInList,
  upsertRoleInList,
  validateAgentGroupForCopy,
  type ProfileClient,
} from './agentProfiles';

function makeClient(handlers: {
  list?: () => Promise<AgentProfile[]>;
  create?: (input: CreateAgentProfileInput & { idempotencyKey?: string }) => Promise<AgentProfile>;
  update?: (
    profileId: string,
    input: UpdateAgentProfileInput & { idempotencyKey?: string },
  ) => Promise<AgentProfile>;
}): ProfileClient {
  return {
    listProfiles: handlers.list ?? (async () => []),
    createProfile:
      handlers.create ??
      (async () => {
        throw new Error('not implemented');
      }),
    updateProfile:
      handlers.update ??
      (async () => {
        throw new Error('not implemented');
      }),
  };
}

test('listAgentProfiles delegates to QuestClient.listProfiles and validates shape', async () => {
  const profiles: AgentProfile[] = [
    { id: 'role-agy-coder', name: '公输', runtimeKind: 'acp', revision: 1 },
    { id: 'role-codex', name: '明鉴', runtimeKind: 'codex', revision: 2 },
  ];
  const client = makeClient({ list: async () => profiles });
  const result = await listAgentProfiles(client);
  assert.deepEqual(result, profiles);
});

test('createAgentProfile and updateAgentProfile forward trimmed params, targetId, and idempotencyKey', async () => {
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
  let seenCreate: (CreateAgentProfileInput & { idempotencyKey?: string }) | undefined;
  let seenUpdate:
    | { id: string; input: UpdateAgentProfileInput & { idempotencyKey?: string } }
    | undefined;

  const client = makeClient({
    create: async (input) => {
      seenCreate = input;
      return created;
    },
    update: async (id, input) => {
      seenUpdate = { id, input };
      return updated;
    },
  });

  const resCreate = await createAgentProfile(client, {
    name: '  公输  ',
    runtimeKind: 'acp',
    idempotencyKey: 'idem-create-1',
  });
  assert.deepEqual(resCreate, created);
  assert.deepEqual(seenCreate, {
    name: '公输',
    runtimeKind: 'acp',
    idempotencyKey: 'idem-create-1',
  });

  const resUpdate = await updateAgentProfile(client, 'profile-gongshu', {
    name: '公输',
    runtimeKind: 'codex',
    expectedRevision: 1,
    idempotencyKey: 'idem-update-1',
  });
  assert.deepEqual(resUpdate, updated);
  assert.deepEqual(seenUpdate, {
    id: 'profile-gongshu',
    input: {
      name: '公输',
      runtimeKind: 'codex',
      expectedRevision: 1,
      idempotencyKey: 'idem-update-1',
    },
  });
});

test('getRoleModelCacheKey isolates task-scoped model caches from global cache', () => {
  assert.equal(getRoleModelCacheKey('profile-1'), 'global::profile-1');
  assert.equal(getRoleModelCacheKey('profile-1', ''), 'global::profile-1');
  assert.equal(getRoleModelCacheKey('profile-1', 'task-a'), 'task-a::profile-1');
  assert.notEqual(
    getRoleModelCacheKey('profile-1', 'task-a'),
    getRoleModelCacheKey('profile-1', 'task-b'),
  );
  assert.notEqual(
    getRoleModelCacheKey('profile-1', 'task-a'),
    getRoleModelCacheKey('profile-1'),
  );
});

test('findDuplicateBaseAgents detects collisions after remote profile runtimeKind switch', () => {
  const roles: AgentRole[] = [
    { id: 'p1', name: 'QA-Remote', runtimeKind: 'codex', command: 'codex', args: [] },
    { id: 'p2', name: '明鉴', runtimeKind: 'codex', command: 'codex', args: [] },
    { id: 'p3', name: '鲁班', runtimeKind: 'pi-rpc', command: 'pi', args: [] },
  ];
  assert.deepEqual(findDuplicateBaseAgents([{ roleId: 'p1' }, { roleId: 'p3' }], roles), []);
  assert.deepEqual(findDuplicateBaseAgents([{ roleId: 'p1' }, { roleId: 'p2' }], roles), ['codex']);
});

test('upsertProfileInList and upsertRoleInList update in place or append', () => {
  const p1: AgentProfile = { id: 'p1', name: 'QA-Old', runtimeKind: 'acp', revision: 1 };
  const p1v2: AgentProfile = { id: 'p1', name: 'QA-Remote', runtimeKind: 'codex', revision: 2 };
  assert.deepEqual(upsertProfileInList([p1], p1v2), [p1v2]);

  const r1: AgentRole = { id: 'p1', name: 'QA-Old', runtimeKind: 'acp', command: 'agy', args: [] };
  const r1v2: AgentRole = {
    id: 'p1',
    name: 'QA-Remote',
    runtimeKind: 'codex',
    command: 'codex',
    args: [],
  };
  assert.deepEqual(upsertRoleInList([r1], r1v2), [r1v2]);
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

  const existingTask: Task = {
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

  assert.equal(
    resolveTaskMemberRuntimeKind('role-agy-coder', {
      task: legacyTask,
      sessions: legacySessions,
      roles: globalRoles,
    }),
    'acp',
  );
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

test('validateAgentGroupForCopy rejects duplicate BaseAgent or missing member without silent truncation', () => {
  const roles: AgentRole[] = [
    { id: 'p-coder', name: 'CoderFirst', runtimeKind: 'codex', command: 'codex', args: [] },
    { id: 'p-review', name: 'ReviewSecond', runtimeKind: 'codex', command: 'codex', args: [] },
  ];
  const pairGroup: AgentGroup = {
    id: 'grp-pair',
    name: 'PairQA',
    members: [
      { roleId: 'p-coder', responsibility: '开发' },
      { roleId: 'p-review', responsibility: '审查' },
    ],
    createdAt: 1,
    updatedAt: 1,
  };

  const dupRes = validateAgentGroupForCopy(pairGroup, roles);
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) {
    assert.deepEqual(dupRes.duplicateBaseAgents, ['codex']);
    assert.match(dupRes.error, /CoderFirst、ReviewSecond/);
    assert.match(dupRes.error, /PairQA/);
  }

  const missingGroup: AgentGroup = {
    id: 'grp-missing',
    name: 'BrokenGroup',
    members: [
      { roleId: 'p-coder', responsibility: '开发' },
      { roleId: 'p-deleted', responsibility: '审查' },
    ],
    createdAt: 1,
    updatedAt: 1,
  };
  const missingRes = validateAgentGroupForCopy(missingGroup, roles);
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) {
    assert.deepEqual(missingRes.missingRoleIds, ['p-deleted']);
    assert.match(missingRes.error, /已失联/);
  }
});

test('sanitizeMembersForCatalogs strips stale model/effort after BaseAgent switch while preserving responsibility', () => {
  const roles: AgentRole[] = [
    { id: 'p-coder', name: 'CoderFirst', runtimeKind: 'codex', command: 'codex', args: [] },
  ];
  const catalogs: Record<string, AgentRoleModelsResponse> = {
    [getRoleModelCacheKey('p-coder')]: {
      roleId: 'p-coder',
      runtimeKind: 'codex',
      supported: true,
      models: [
        {
          id: 'codex-only',
          displayName: 'Codex Only',
          isDefault: true,
          supportedReasoningEfforts: [{ id: 'medium', label: 'Medium' }],
        },
      ],
      defaultModelId: 'codex-only',
    },
  };

  const res = sanitizeMembersForCatalogs(
    [
      {
        roleId: 'p-coder',
        model: 'acp-only',
        reasoningEffort: 'high',
        responsibility: '开发',
      },
    ],
    roles,
    catalogs,
  );
  assert.equal(res.changed, true);
  assert.deepEqual(res.clearedMemberNames, ['CoderFirst']);
  assert.deepEqual(res.members, [{ roleId: 'p-coder', responsibility: '开发' }]);

  // Also test stale effort on a valid model
  const effortRes = sanitizeMembersForCatalogs(
    [
      {
        roleId: 'p-coder',
        model: 'codex-only',
        reasoningEffort: 'xhigh',
        responsibility: '开发',
      },
    ],
    roles,
    catalogs,
  );
  assert.equal(effortRes.changed, true);
  assert.deepEqual(effortRes.members, [
    { roleId: 'p-coder', model: 'codex-only', responsibility: '开发' },
  ]);
});
