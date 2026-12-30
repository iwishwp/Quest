import { QuestClient } from '@quest/client';

sessionStorage.setItem('quest.humanToken', 'fixture-synthetic-token');
sessionStorage.setItem('quest.activeView', 'tasks');

const snapshot = {
  projects: [{ id: 'p-1', name: '示例项目', rootPath: '/tmp/synthetic-project' }],
  tasks: [],
  links: [],
  roles: [
    { id: 'dev', name: '公输', runtimeKind: 'codex' },
    { id: 'review', name: '明鉴', runtimeKind: 'acp' },
  ],
  profiles: [],
  agentAvailability: [
    {
      roleId: 'dev',
      roleName: '公输',
      runtimeKind: 'codex',
      command: 'codex',
      status: 'available',
      version: '0.1.0-synth',
      detail: '合成基座可用',
    },
  ],
  legacyDemoData: null,
  agentGroups: [],
  sessions: [],
  bridges: [
    { id: 'bridge-1', name: 'WebSocket 通道', status: 'connected', detail: '本地合成通道' },
  ],
  gitlabConfig: {
    baseUrl: 'https://gitlab.synthetic.test',
    projectId: 'team/quest',
    hasPersonalPat: false,
    roleBots: [
      { roleId: 'dev', roleName: 'dev', displayName: '公输', configured: false },
    ],
  },
  messagesByTask: {},
  operationApprovals: [],
};

let connectionHandler = null;
let unauthorizedHandler = null;

QuestClient.exchangeLocalBootstrap = async () => ({ token: 'fixture-repaired-token' });
Object.assign(QuestClient.prototype, {
  connect() {},
  disconnect() {},
  onEvent() {},
  onConnectionState(fn) {
    connectionHandler = fn;
    fn('connected');
  },
  onUnauthorized(fn) {
    unauthorizedHandler = fn;
  },
  async getSnapshot() {
    return structuredClone(snapshot);
  },
  async listOperations() {
    return [];
  },
  async listOperationApprovals() {
    return [];
  },
  async listProfiles() {
    return [];
  },
  async listRoleModels() {
    return { models: [], efforts: [] };
  },
  async recheckAvailability() {
    return snapshot.agentAvailability;
  },
  async saveGitLabConfig(input) {
    return {
      ...snapshot.gitlabConfig,
      baseUrl: input.baseUrl,
      projectId: input.projectId,
    };
  },
});

let currentStatus = {
  platform: 'linux',
  state: 'unavailable',
  reason: 'service_missing',
  repositories: [],
};
let statusError = null;
let nextStatusDeferred = false;
const deferredStatusQueue = [];
let nextActionResult = { status: 'opened' };
let actionError = null;
const actionCalls = [];

function installDesktopBridge(platform = 'linux') {
  window.questDesktop = {
    isDesktop: true,
    platform,
    async getGitHubAuthStatus() {
      if (nextStatusDeferred) {
        nextStatusDeferred = false;
        return await new Promise((resolve, reject) => {
          deferredStatusQueue.push({ resolve, reject });
        });
      }
      if (statusError) {
        const err = statusError;
        statusError = null;
        throw err;
      }
      return structuredClone(currentStatus);
    },
    async requestGitHubAuthorization(action) {
      actionCalls.push(action);
      if (actionError) {
        const err = actionError;
        actionError = null;
        throw err;
      }
      return structuredClone(nextActionResult);
    },
  };
}

window.authHarness = {
  setWebMode() {
    delete window.questDesktop;
  },
  setLegacyBridgeMode(platform = 'linux') {
    window.questDesktop = {
      isDesktop: true,
      platform,
      async getSystemAuthStatus() {
        return {
          platform,
          encryptionAvailable: true,
          providerLabel: 'Synthetic safeStorage',
          detail: 'safeStorage alone must not enable GitHub auth',
        };
      },
    };
  },
  setDesktopMode(platform = 'linux', status) {
    currentStatus = status ?? {
      platform,
      state: 'unavailable',
      reason: 'service_missing',
      repositories: [],
    };
    statusError = null;
    installDesktopBridge(platform);
  },
  setStatus(status) {
    currentStatus = status;
    statusError = null;
  },
  setNextStatusError(message) {
    statusError = new Error(message);
  },
  deferNextStatus() {
    nextStatusDeferred = true;
  },
  resolveDeferredStatus(index, status) {
    const entry = deferredStatusQueue[index];
    if (!entry) throw new Error('missing deferred status at ' + index);
    entry.resolve(structuredClone(status));
  },
  pendingDeferredCount() {
    return deferredStatusQueue.length;
  },
  setNextActionResult(result) {
    nextActionResult = result;
    actionError = null;
  },
  setNextActionError(message) {
    actionError = new Error(message);
  },
  getActionCalls() {
    return [...actionCalls];
  },
  clearActionCalls() {
    actionCalls.length = 0;
  },
  setConnectionState(state) {
    connectionHandler?.(state);
  },
  revokeSession() {
    unauthorizedHandler?.();
  },
};

// Default to normal Web mode before test configures specific scenarios.
delete window.questDesktop;
