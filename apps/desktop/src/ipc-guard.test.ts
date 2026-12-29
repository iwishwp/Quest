import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTrustedMainWindowIpcEvent,
  parseGitHubAuthAction,
  type IpcEventLike,
  type IpcFrameLike,
  type TrustedMainWindowContext,
} from './ipc-guard.js';

const ALLOWED_ORIGIN = 'http://127.0.0.1:43991';

function createValidEvent(overrides?: {
  senderId?: number;
  destroyed?: boolean;
  senderUrl?: string;
  mainFrame?: IpcFrameLike | null;
  senderFrame?: IpcFrameLike | null;
}): IpcEventLike {
  const defaultMainFrame: IpcFrameLike = {
    url: `${ALLOWED_ORIGIN}/settings`,
    parent: null,
    routingId: 10,
    processId: 100,
  };
  const mainFrame = overrides && 'mainFrame' in overrides ? overrides.mainFrame ?? null : defaultMainFrame;
  const senderFrame =
    overrides && 'senderFrame' in overrides ? overrides.senderFrame ?? null : mainFrame;
  return {
    sender: {
      id: overrides?.senderId ?? 42,
      mainFrame,
      isDestroyed: () => overrides?.destroyed ?? false,
      getURL: () => overrides?.senderUrl ?? `${ALLOWED_ORIGIN}/settings`,
    },
    senderFrame,
  };
}

const VALID_CONTEXT: TrustedMainWindowContext = {
  allowedOrigin: ALLOWED_ORIGIN,
  mainWindowAlive: true,
  mainWindowWebContentsId: 42,
};

test('isTrustedMainWindowIpcEvent allows valid main window top-level frame on local UI origin', () => {
  assert.equal(isTrustedMainWindowIpcEvent(createValidEvent(), VALID_CONTEXT), true);
});

test('isTrustedMainWindowIpcEvent rejects subframes even when same-origin', () => {
  const mainFrame: IpcFrameLike = {
    url: `${ALLOWED_ORIGIN}/`,
    parent: null,
    routingId: 10,
    processId: 100,
  };
  const sameOriginSubframe: IpcFrameLike = {
    url: `${ALLOWED_ORIGIN}/embedded`,
    parent: mainFrame,
    routingId: 11,
    processId: 100,
  };
  const mismatchedRoutingFrame: IpcFrameLike = {
    url: `${ALLOWED_ORIGIN}/`,
    parent: null,
    routingId: 12,
    processId: 100,
  };
  const mismatchedProcessFrame: IpcFrameLike = {
    url: `${ALLOWED_ORIGIN}/`,
    parent: null,
    routingId: 10,
    processId: 200,
  };

  assert.equal(
    isTrustedMainWindowIpcEvent(
      createValidEvent({ mainFrame, senderFrame: sameOriginSubframe }),
      VALID_CONTEXT,
    ),
    false,
  );
  assert.equal(
    isTrustedMainWindowIpcEvent(
      createValidEvent({ mainFrame, senderFrame: mismatchedRoutingFrame }),
      VALID_CONTEXT,
    ),
    false,
  );
  assert.equal(
    isTrustedMainWindowIpcEvent(
      createValidEvent({ mainFrame, senderFrame: mismatchedProcessFrame }),
      VALID_CONTEXT,
    ),
    false,
  );
});

test('isTrustedMainWindowIpcEvent rejects external windows, destroyed windows, and missing bridge', () => {
  assert.equal(
    isTrustedMainWindowIpcEvent(createValidEvent({ senderId: 99 }), VALID_CONTEXT),
    false,
  );
  assert.equal(
    isTrustedMainWindowIpcEvent(createValidEvent({ destroyed: true }), VALID_CONTEXT),
    false,
  );
  assert.equal(
    isTrustedMainWindowIpcEvent(createValidEvent(), {
      ...VALID_CONTEXT,
      mainWindowAlive: false,
    }),
    false,
  );
  assert.equal(
    isTrustedMainWindowIpcEvent(createValidEvent(), {
      ...VALID_CONTEXT,
      allowedOrigin: null,
    }),
    false,
  );
  assert.equal(
    isTrustedMainWindowIpcEvent(createValidEvent({ senderFrame: null }), VALID_CONTEXT),
    false,
  );
});

test('isTrustedMainWindowIpcEvent rejects external navigation and non-local schemes', () => {
  for (const badUrl of [
    'https://github.com/login/device',
    'https://evil.example/phish',
    'http://127.0.0.1:43992/',
    'file:///etc/passwd',
    'data:text/html,<h1>hi</h1>',
    'about:blank',
    'javascript:alert(1)',
  ]) {
    assert.equal(
      isTrustedMainWindowIpcEvent(
        createValidEvent({
          senderUrl: badUrl,
          mainFrame: { url: badUrl, parent: null, routingId: 10, processId: 100 },
        }),
        VALID_CONTEXT,
      ),
      false,
      `should reject ${badUrl}`,
    );
  }

  // Also reject mismatched sender URL vs frame URL during navigation transitions.
  assert.equal(
    isTrustedMainWindowIpcEvent(
      createValidEvent({
        senderUrl: 'https://evil.example/',
      }),
      VALID_CONTEXT,
    ),
    false,
  );
});

test('parseGitHubAuthAction accepts only strict whitelist actions and rejects unknown inputs', () => {
  assert.equal(parseGitHubAuthAction('connect'), 'connect');
  assert.equal(parseGitHubAuthAction('reauthenticate'), 'reauthenticate');
  assert.equal(parseGitHubAuthAction('cancel'), 'cancel');

  for (const invalid of [
    '',
    ' ',
    'connect ',
    'CONNECT',
    'import_bot',
    'bot_import',
    'approve',
    'revoke',
    '__proto__',
    'toString',
    null,
    undefined,
    123,
    true,
    { action: 'connect' },
    ['connect'],
  ]) {
    assert.equal(parseGitHubAuthAction(invalid), null);
  }
});
