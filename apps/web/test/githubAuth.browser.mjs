import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);

const screenshotDir = process.env.QUEST_SCREENSHOTS || '';
if (screenshotDir) {
  await fs.mkdir(screenshotDir, { recursive: true });
}

const chromeCandidates = [
  process.env.CHROME_BIN,
  '/usr/sbin/google-chrome',
  '/usr/bin/google-chrome',
  '/opt/google/chrome/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

let chromeBin = null;
for (const candidate of chromeCandidates) {
  try {
    await fs.access(candidate);
    chromeBin = candidate;
    break;
  } catch {
    // continue
  }
}
if (!chromeBin) {
  throw new Error('Chrome binary not found; set CHROME_BIN or install google-chrome');
}

async function launchChrome(tempDir) {
  const userDataDir = path.join(tempDir, 'chrome-profile');
  const fakeHome = path.join(tempDir, 'home');
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.mkdir(fakeHome, { recursive: true });

  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      '--window-size=1280,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    {
      env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: fakeHome, XDG_CACHE_HOME: fakeHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chrome DevTools timeout: ${stderr}`)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const baseHttp = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  return {
    proc,
    baseHttp,
    async close() {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
    },
  };
}

class CdpPage {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const text =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          'Uncaught page exception';
        this.errors.push(text);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const args = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (!args.includes('favicon.ico')) {
          this.errors.push(args);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(fnOrExpr, arg) {
    const expression =
      typeof fnOrExpr === 'function'
        ? `(${fnOrExpr.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`
        : fnOrExpr;
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluate error',
      );
    }
    return res.result?.value;
  }

  async waitFor(predicateFn, arg, label = 'condition', timeoutMs = 6000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await this.evaluate(predicateFn, arg);
      if (ok) return ok;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  async clickButton(label, scopeSelector = 'body') {
    const clicked = await this.evaluate(
      ({ label: target, scope }) => {
        const rootEl = document.querySelector(scope);
        if (!rootEl) return false;
        const buttons = [...rootEl.querySelectorAll('button')];
        const btn = buttons.find((b) => {
          const text = (b.textContent || '').trim();
          const title = (b.getAttribute('title') || '').trim();
          const aria = (b.getAttribute('aria-label') || '').trim();
          return text === target || title === target || aria === target;
        });
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      },
      { label, scope: scopeSelector },
    );
    assert.equal(clicked, true, `Expected enabled button "${label}" in ${scopeSelector}`);
  }

  async isButtonDisabled(label, scopeSelector = 'body') {
    return await this.evaluate(
      ({ label: target, scope }) => {
        const rootEl = document.querySelector(scope);
        if (!rootEl) return null;
        const buttons = [...rootEl.querySelectorAll('button')];
        const btn = buttons.find((b) => (b.textContent || '').trim() === target);
        return btn ? Boolean(btn.disabled) : null;
      },
      { label, scope: scopeSelector },
    );
  }

  async setInputValue(selector, value) {
    const ok = await this.evaluate(
      ({ selector: sel, value: val }) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        proto.set.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      },
      { selector, value },
    );
    assert.equal(ok, true, `Expected input matching ${selector}`);
  }

  async pressEscape() {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(filePath, Buffer.from(data, 'base64'));
  }

  async close() {
    this.ws.close();
  }
}

async function openCdpPage(baseHttp) {
  const res = await fetch(`${baseHttp}/json/new?about:blank`, { method: 'PUT' });
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const page = new CdpPage(ws);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return {
    page,
    async dispose() {
      await page.close();
      await fetch(`${baseHttp}/json/close/${target.id}`).catch(() => {});
    },
  };
}

const server = await createServer({
  root,
  configFile: false,
  esbuild: { jsx: 'automatic' },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [
    {
      name: 'isolated-github-auth-fixture',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/src/main.tsx')) {
          return "import '../test/githubAuthFixture.js';\n" + code;
        }
      },
    },
  ],
});

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-github-auth-chrome-'));
let chrome;
try {
  await server.listen();
  const url = server.resolvedUrls.local[0];
  chrome = await launchChrome(tempDir);

  for (const theme of ['light', 'dark']) {
    const { page, dispose } = await openCdpPage(chrome.baseHttp);
    const shot = async (name) => {
      if (!screenshotDir) return;
      await page.screenshot(path.join(screenshotDir, `${theme}-github-auth-${name}.png`));
    };
    const githubSel = 'section[aria-label="GitHub 本人授权"]';
    const gitlabSel = 'section[aria-label="自建 GitLab 与角色 Bot 凭据"]';
    const dialogSel = '[role="dialog"]';

    const githubText = () =>
      page.evaluate((sel) => document.querySelector(sel)?.innerText || '', githubSel);
    const waitGithubText = (pattern) =>
      page.waitFor(
        ({ sel, pat }) => new RegExp(pat).test(document.querySelector(sel)?.innerText || ''),
        { sel: githubSel, pat: pattern },
        `GitHub section matching /${pattern}/`,
      );
    const openSettings = async () => {
      await page.clickButton('通道与凭据设置');
      await page.waitFor((sel) => Boolean(document.querySelector(sel)), dialogSel, 'Settings dialog');
    };

    try {
      await page.send('Page.navigate', { url });
      await page.waitFor(
        () => Boolean(document.querySelector('button[aria-label="通道与凭据设置"]')),
        undefined,
        'app shell ready',
      );
      if (theme === 'dark') {
        await page.clickButton('切换明暗主题');
        await page.waitFor(() => document.documentElement.dataset.theme === 'dark', undefined, 'dark theme');
      }

      // 1. Normal Web mode: no window.questDesktop -> unavailable, button disabled, other settings preserved
      await openSettings();
      await waitGithubText('当前为普通 Web 浏览器，无法发起本人授权');
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);
      assert.equal(
        await page.evaluate((sel) => document.querySelectorAll(`${sel} input`).length, githubSel),
        0,
      );
      assert.match(await githubText(), /仅用于你本人批准 GitHub PR；合入由独立执行者（公输）在门禁通过后完成/);
      assert.match(await githubText(), /短码只会在受保护窗口中出现/);
      assert.match(
        await page.evaluate((sel) => document.querySelector(sel)?.innerText || '', gitlabSel),
        /自建 GITLAB 与角色 BOT 凭据/,
      );
      assert.match(
        await page.evaluate((sel) => document.querySelector(sel)?.innerText || '', dialogSel),
        /本机 BASEAGENT 可用性/,
      );
      await shot('01-web-unavailable');

      // Keyboard Esc closes SettingsModal
      await page.pressEscape();
      await page.waitFor((sel) => !document.querySelector(sel), dialogSel, 'dialog closed by Esc');

      // 2. Legacy bridge with safeStorage encryptionAvailable=true -> still unavailable (no downgrade)
      await page.evaluate(() => window.authHarness.setLegacyBridgeMode('linux'));
      await openSettings();
      await waitGithubText('当前桌面端版本过旧，缺少受保护授权接口');
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);
      assert.match(await githubText(), /Linux/);

      // Fill GitLab draft to verify preservation across GitHub refreshes/actions
      await page.setInputValue(`${gitlabSel} input`, 'https://draft.gitlab.local');

      // 3. Platform-specific missing isolation / human verification across Windows, macOS, Linux
      await page.evaluate(() => {
        window.authHarness.setDesktopMode('win32', {
          platform: 'win32',
          state: 'unavailable',
          reason: 'service_missing',
          repositories: [],
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('当前版本未检测到受保护凭据服务');
      assert.match(await githubText(), /Windows/);
      assert.match(await githubText(), /无需手动安装/);
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);

      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'darwin',
          state: 'locked',
          reason: 'human_verification_required',
          account: 'stale-should-hide',
          repositories: ['acme/stale'],
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('需要系统级真人核验，当前已锁定');
      assert.match(await githubText(), /Touch ID/);
      assert.doesNotMatch(await githubText(), /stale-should-hide|acme\/stale/);
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);
      await shot('02-macos-locked-human-verify');

      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'unavailable',
          reason: 'isolation_unverified',
          repositories: [],
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('安全边界未通过校验，已禁用授权');
      assert.match(await githubText(), /Linux/);
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);

      // 3b. Malformed/anomalous ready payloads must fail closed without echoing sensitive values
      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'unknown',
          state: 'ready',
          reason: 'ok',
          repositories: [],
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('当前平台不受支持，已禁用授权');
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);

      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('无法确认受保护授权状态');
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);

      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          account: 'qhs_SYNTHETIC_SAMPLE',
          repositories: ['/tmp/file.pem'],
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('无法确认受保护授权状态');
      assert.doesNotMatch(await githubText(), /qhs_SYNTHETIC_SAMPLE|file\.pem|已绑定/);
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);

      // Quest Agent grant prefix in repository field must also fail closed without echoing
      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          account: 'iwishwp',
          repositories: ['acme/qag_SYNTHETIC_SAMPLE'],
        });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('无法确认受保护授权状态');
      assert.doesNotMatch(await githubText(), /qag_SYNTHETIC_SAMPLE|iwishwp|已绑定/);
      assert.equal(await page.isButtonDisabled('发起本人授权', githubSel), true);

      // Status read throws raw secret/short-code/path -> no raw text leaked
      await page.evaluate(() => {
        window.authHarness.setNextStatusError('gho_FAKE_SECRET /home/u/.ssh/id_rsa CODE-9999');
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('无法确认受保护授权状态');
      assert.doesNotMatch(await githubText(), /gho_FAKE_SECRET|id_rsa|CODE-9999/);

      // 4. Ready unbound -> connect -> opened (not bound!) -> cancel -> error recovery -> connect -> refresh -> bound
      await page.evaluate(() => {
        window.authHarness.clearActionCalls();
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
        });
        window.authHarness.setNextActionResult({ status: 'opened' });
      });
      await page.clickButton('刷新状态', githubSel);
      await waitGithubText('尚未绑定');
      await page.clickButton('发起本人授权', githubSel);
      await waitGithubText('已启动受保护的 GitHub 本人授权窗口（尚未完成绑定）');
      assert.doesNotMatch(await githubText(), /已绑定/);

      // Cancel
      await page.evaluate(() => {
        window.authHarness.setNextActionResult({ status: 'cancelled' });
      });
      await page.clickButton('取消授权', githubSel);
      await waitGithubText('已取消本次受保护授权引导');

      // Retry error with raw secret -> no leak, recoverable
      await page.evaluate(() => {
        window.authHarness.setNextActionError('BEGIN PRIVATE KEY /tmp/key.pem SHORT-4321');
      });
      await page.clickButton('发起本人授权', githubSel);
      await waitGithubText('未能启动受保护的 GitHub 本人授权窗口');
      assert.doesNotMatch(await githubText(), /PRIVATE KEY|key\.pem|SHORT-4321/);

      // Retry succeeds -> opened -> protected window completes -> refresh shows bound
      await page.evaluate(() => {
        window.authHarness.setNextActionResult({ status: 'opened' });
      });
      await page.clickButton('发起本人授权', githubSel);
      await page.waitFor(
        (sel) => [...document.querySelectorAll(`${sel} button`)].some((b) => b.textContent.trim() === '已完成，刷新状态'),
        githubSel,
        'refresh after opened button',
      );
      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          account: 'sk-user',
          repositories: ['acme/sk-user', 'acme/docs'],
        });
      });
      await page.clickButton('已完成，刷新状态', githubSel);
      await waitGithubText('sk-user');
      assert.match(await githubText(), /acme\/sk-user/);
      assert.match(await githubText(), /acme\/docs/);
      assert.match(await githubText(), /绑定不代表对特定仓库拥有批准权限/);
      await shot('03-bound-ready');

      // Reauthenticate
      await page.evaluate(() => {
        window.authHarness.setNextActionResult({ status: 'opened' });
      });
      await page.clickButton('重新认证', githubSel);
      await waitGithubText('已启动受保护的 GitHub 重新认证窗口');
      await page.clickButton('已完成，刷新状态', githubSel);
      await waitGithubText('sk-user');

      const recordedActions = await page.evaluate(() => window.authHarness.getActionCalls());
      assert.deepEqual(recordedActions, ['connect', 'cancel', 'connect', 'connect', 'reauthenticate']);

      // Verify GitLab draft survived all GitHub refreshes & actions
      assert.equal(
        await page.evaluate((sel) => document.querySelector(`${sel} input`)?.value, gitlabSel),
        'https://draft.gitlab.local',
      );

      // 5. Stale out-of-order status response cannot overwrite newer status
      await page.evaluate(() => window.authHarness.deferNextStatus());
      await page.clickButton('刷新状态', githubSel);
      await page.waitFor(() => window.authHarness.pendingDeferredCount() === 1, undefined, 'deferred #1');
      await page.pressEscape();
      await page.waitFor((sel) => !document.querySelector(sel), dialogSel, 'dialog closed');
      await openSettings();
      await waitGithubText('sk-user');
      await page.evaluate(() => {
        window.authHarness.resolveDeferredStatus(0, {
          platform: 'linux',
          state: 'unavailable',
          reason: 'service_missing',
          repositories: [],
        });
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.match(await githubText(), /sk-user/);

      // 6. Temporary disconnect preserves GitLab draft; reconnect keeps draft intact
      await page.setInputValue(`${gitlabSel} input`, 'https://draft-preserved.gitlab.local');
      await page.evaluate(() => window.authHarness.setConnectionState('disconnected'));
      await waitGithubText('当前与本地 Daemon 连接已中断（已保留表单草稿）');
      assert.equal(
        await page.evaluate((sel) => document.querySelector(`${sel} input`)?.value, gitlabSel),
        'https://draft-preserved.gitlab.local',
      );
      await page.evaluate(() => window.authHarness.setConnectionState('connected'));
      await page.waitFor(
        (sel) => !(document.querySelector(sel)?.innerText || '').includes('当前与本地 Daemon 连接已中断'),
        githubSel,
        'reconnect clears disconnect note',
      );
      assert.equal(
        await page.evaluate((sel) => document.querySelector(`${sel} input`)?.value, gitlabSel),
        'https://draft-preserved.gitlab.local',
      );

      // 7. Session revocation closes modal, ignores stale in-flight response, and re-pairs cleanly
      await page.evaluate(() => window.authHarness.deferNextStatus());
      await page.clickButton('刷新状态', githubSel);
      await page.waitFor(() => window.authHarness.pendingDeferredCount() === 2, undefined, 'deferred #2');
      await page.evaluate(() => window.authHarness.revokeSession());
      await page.waitFor(() => Boolean(document.querySelector('#quest-pairing-code')), undefined, 'pairing screen');
      assert.equal(await page.evaluate((sel) => document.querySelectorAll(sel).length, dialogSel), 0);

      await page.evaluate(() => {
        window.authHarness.setStatus({
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
        });
      });
      await page.setInputValue('#quest-pairing-code', 'synthetic-repair');
      await page.clickButton('配对并进入');
      await page.waitFor(
        () => Boolean(document.querySelector('button[aria-label="通道与凭据设置"]')),
        undefined,
        're-paired app shell',
      );
      await openSettings();
      await waitGithubText('尚未绑定');
      await page.evaluate(() => {
        window.authHarness.resolveDeferredStatus(1, {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          account: 'revoked-session-account',
          repositories: ['acme/revoked'],
        });
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.doesNotMatch(await githubText(), /revoked-session-account/);
      assert.equal(
        await page.evaluate((sel) => document.querySelector(`${sel} input`)?.value, gitlabSel),
        'https://gitlab.synthetic.test',
      );
      await shot('04-repaired-clean');

      assert.deepEqual(page.errors, []);
      console.log(theme, 'PASS');
    } catch (err) {
      await shot('failure').catch(() => {});
      console.error(theme, 'FAIL', page.errors);
      throw err;
    } finally {
      await dispose();
    }
  }
} finally {
  await chrome?.close();
  await server.close();
  await fs.rm(tempDir, { recursive: true, force: true });
}
