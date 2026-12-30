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

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  async screenshot(name) {
    if (!screenshotDir) return;
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(screenshotDir, `${name}.png`), Buffer.from(res.data, 'base64'));
  }

  async close() {
    this.ws.close();
  }
}

async function openPage(chrome, url, initScript = '') {
  const targetRes = await fetch(`${chrome.baseHttp}/json/new?${encodeURIComponent('about:blank')}`, {
    method: 'PUT',
  });
  const target = await targetRes.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const page = new CdpPage(ws);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  if (initScript) {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
  }
  await page.send('Page.navigate', { url });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const text = await page.eval('document.body ? document.body.innerText : ""');
    if (text && text.includes('智能体管理')) {
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  await new Promise((r) => setTimeout(r, 200));
  return page;
}

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quest-bot-browser-'));
const vite = await createServer({
  root,
  server: { port: 0, host: '127.0.0.1', watch: { usePolling: true, interval: 60000 } },
  logLevel: 'error',
  plugins: [
    {
      name: 'github-bot-fixture',
      configureServer(server) {
        server.middlewares.use('/__github-bot-fixture', async (req, res, next) => {
          try {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="UTF-8" /></head><body><div id="root"></div><script type="module" src="/test/githubBotFixture.js"></script></body></html>`;
            const html = await server.transformIndexHtml(req.url || '/__github-bot-fixture', rawHtml);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
          } catch (err) {
            next(err);
          }
        });
      },
    },
  ],
});

let chrome;
try {
  await vite.listen();
  const addr = vite.httpServer.address();
  const url = `http://127.0.0.1:${addr.port}/__github-bot-fixture`;
  chrome = await launchChrome(tempDir);

  // 1. Negative case: ordinary Web browser (no window.questDesktop) => disabled
  const webPage = await openPage(chrome, url);
  const webText = await webPage.eval('document.body.innerText');
  assert.ok(webText.includes('当前为普通 Web 浏览器，已禁用 GitHub Bot 凭据绑定'));
  assert.ok(webText.includes('不可用'));
  assert.equal(webText.includes('选择 PEM 文件并核验绑定'), false);
  assert.equal(webPage.errors.length, 0);
  await webPage.screenshot('01-web-disabled-light');
  await webPage.close();

  // 2. Positive & negative cases with synthetic Desktop bridge
  const syntheticDesktopBridgeScript = `
    (() => {
      const bindings = new Map();
      let appInstalled = false;
      window.questDesktop = {
        isDesktop: true,
        platform: 'linux',
        async getGitHubBotStatus() {
          return {
            platform: 'linux',
            state: 'ready',
            reason: 'ok',
            bindings: Array.from(bindings.values()),
          };
        },
        async importGitHubBotBinding(req) {
          if (req.appId === 9999) {
            return { status: 'rejected', code: 'PERMISSION_ESCALATION', message: '角色 executor 不允许授予权限 administration:admin，超出最小权限边界' };
          }
          if (!appInstalled && req.profileId === 'gongshu') {
            appInstalled = true;
            return {
              status: 'not_installed',
              guidance: {
                appId: 7001,
                appNodeId: 'APP_7001',
                clientId: 'Iv1.gongshu7001',
                appSlug: 'quest-gongshu',
                appName: 'Quest Gongshu',
                ownerLogin: 'acme',
                installUrl: 'https://github.com/apps/quest-gongshu/installations/new',
                expectedRepositories: req.repositories,
                reason: 'not_installed',
                summary: '已核验私钥与 App「Quest Gongshu」(quest-gongshu) 归属，但该 App 尚未完成安装，无法启用绑定。',
                steps: [
                  '点击「前往 GitHub 安装 App」打开官方安装页面。',
                  '仅勾选：' + req.repositories.join('、'),
                ],
              },
            };
          }
          const isReviewer = req.role === 'reviewer';
          const slug = isReviewer ? 'quest-mingjian' : 'quest-gongshu';
          const botId = isReviewer ? 77002 : 77001;
          const binding = {
            bindingId: isReviewer ? 'ghapp_mj_1' : 'ghapp_gs_1',
            version: 1,
            profileId: req.profileId,
            role: req.role,
            status: 'active',
            appId: req.appId || 7001,
            appNodeId: isReviewer ? 'APP_7002' : 'APP_7001',
            clientId: req.clientId || ('Iv1.' + slug),
            appSlug: slug,
            appName: isReviewer ? 'Quest Mingjian' : 'Quest Gongshu',
            ownerLogin: 'acme',
            ownerNodeId: 'U_acme',
            installationId: 9001,
            installationAccountLogin: 'acme',
            installationAccountNodeId: 'U_acme',
            repositorySelection: 'selected',
            repositories: req.repositories.map((fullName, idx) => ({ id: 4001 + idx, nodeId: 'R_' + (4001 + idx), fullName })),
            permissions: isReviewer
              ? { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' }
              : { contents: 'write', pull_requests: 'write', metadata: 'read' },
            publicKeyFingerprint: 'sha256:' + 'a'.repeat(64),
            commitIdentity: {
              name: slug + '[bot]',
              email: botId + '+' + slug + '[bot]@users.noreply.github.com',
              botId,
              botNodeId: 'BOT_' + botId,
              botLogin: slug + '[bot]',
            },
            createdAt: '2026-12-30T00:00:00.000Z',
            updatedAt: '2026-12-30T00:00:00.000Z',
            originalFileReminder: '本地导入不会删除原 PEM 文件；如需撤销旧密钥，请前往 GitHub App 设置手动撤销。',
          };
          bindings.set(req.profileId, binding);
          return { status: 'bound', binding };
        },
        async rotateGitHubBotKey(req) {
          const prev = bindings.get(req.profileId);
          if (!prev) return { status: 'rejected', message: '未找到活跃绑定' };
          const updated = {
            ...prev,
            version: prev.version + 1,
            publicKeyFingerprint: 'sha256:' + 'b'.repeat(64),
          };
          bindings.set(req.profileId, updated);
          return {
            status: 'rotated',
            binding: updated,
            previousPublicKeyFingerprint: prev.publicKeyFingerprint,
            gitHubRevocationPrompt: '新密钥已验证并生效，请前往 GitHub App 设置撤销旧密钥。',
          };
        },
        async unbindGitHubBotBinding(req) {
          const prev = bindings.get(req.profileId);
          bindings.delete(req.profileId);
          return {
            status: 'unbound',
            binding: { ...prev, status: 'unbound' },
            gitHubRevocationPrompt: '已完成本地解绑并清除隔离存储中的私钥；不会删除磁盘原 PEM 文件。',
          };
        },
      };
    })();
  `;

  const desktopPage = await openPage(chrome, url, syntheticDesktopBridgeScript);

  // Open minimal-permission registration wizard
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('最小权限注册向导')).click();
  `);
  await new Promise((r) => setTimeout(r, 200));
  let text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('contents:write'));
  assert.ok(text.includes('pull_requests:write'));
  assert.ok(text.includes('禁止授予 checks:write'));

  // Negative case: permission escalation rejected
  await desktopPage.eval(`
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setVal('bot-app-id', '9999');
    setVal('bot-repos', 'acme/quest');
  `);
  await new Promise((r) => setTimeout(r, 100));
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('选择 PEM 文件并核验绑定')).click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('超出最小权限边界'));

  // Not-installed guidance flow
  await desktopPage.eval(`
    const el = document.getElementById('bot-app-id');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, '7001');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  `);
  await new Promise((r) => setTimeout(r, 100));
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('选择 PEM 文件并核验绑定')).click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('该 App 尚未安装到目标仓库'));
  assert.ok(text.includes('前往 GitHub 安装 App'));
  await desktopPage.screenshot('02-not-installed-guidance-light');

  // Retry after installation => bound with commit identity
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('完成安装后重试核验')).click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('已绑定'));
  assert.ok(text.includes('quest-gongshu[bot] <77001+quest-gongshu[bot]@users.noreply.github.com>'));
  assert.equal(text.includes('PRIVATE KEY'), false);

  // Switch BaseAgent (codex -> acp) and verify binding is preserved!
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button[role="radio"]')).find(b => b.textContent.includes('Antigravity')).click();
  `);
  await new Promise((r) => setTimeout(r, 200));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('切换默认 BaseAgent 后，将自动保留当前 GitHub Bot 绑定'));
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('保存修改')).click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('已绑定'));
  assert.ok(text.includes('77001+quest-gongshu[bot]@users.noreply.github.com'));

  // Rotate key
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('轮换私钥')).click();
  `);
  await new Promise((r) => setTimeout(r, 150));
  await desktopPage.eval(`
    const cb = document.querySelector('input[type="checkbox"]');
    cb.click();
  `);
  await new Promise((r) => setTimeout(r, 150));
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('选择新 PEM 并轮换')).click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('私钥已轮换至 v2'));
  assert.ok(text.includes('sha256:' + 'b'.repeat(64)));

  // Switch to Dark theme and screenshot
  await desktopPage.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
  await new Promise((r) => setTimeout(r, 150));
  await desktopPage.screenshot('03-bound-rotated-dark');

  // Unbind
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('本地解绑')).click();
  `);
  await new Promise((r) => setTimeout(r, 150));
  await desktopPage.eval(`
    Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('确认本地解绑')).click();
  `);
  await new Promise((r) => setTimeout(r, 300));
  text = await desktopPage.eval('document.body.innerText');
  assert.ok(text.includes('已完成本地解绑'));
  assert.ok(text.includes('未绑定'));
  assert.equal(desktopPage.errors.length, 0);
  await desktopPage.close();

  console.log('[githubBot.browser] PASS: web disabled, wizard, escalation reject, not-installed guidance, bind, BaseAgent switch preservation, rotate, dark theme, unbind');
} finally {
  if (chrome) await chrome.close();
  await vite.close();
  await fs.rm(tempDir, { recursive: true, force: true });
}
