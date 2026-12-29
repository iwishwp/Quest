// Run after npm run build. Pass a local Playwright package and Chrome executable.
// All app requests go to the actual local Web, Daemon, Client and SQLite stack.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { preview } from 'vite';
import { integrationFixture } from '../apps/daemon/src/change-providers/integration-fixture.ts';

const { chromium } = createRequire(import.meta.url)(process.argv[2] || 'playwright');
const evidence = mkdtempSync(join(tmpdir(), 'quest-m365-'));
const browser = await chromium.launch({
  executablePath: process.argv[3], headless: true, args: ['--disable-background-networking'],
});
console.log('Chrome', browser.version(), evidence);

async function scenario(kind, mode) {
  const f = await integrationFixture(kind, 500, mode !== 'disabled');
  const pages = [];
  let web;
  let daemon = f.server;
  const errors = [];
  let expectedDenial = false;
  const prefix = kind + '-' + mode;
  const shot = (p, label) => p.screenshot({ path: join(evidence, prefix + '-' + label + '.png') });
  try {
    await f.client.setupAssistant({ name: '个人助理', runtimeKind: 'codex' });
    f.state.checks = 'pending';
    f.state.rules = false;
    f.state.approved = mode === 'external';
    const startWeb = port => preview({
      root: resolve('apps/web'), configFile: false, logLevel: 'silent',
      preview: {
        host: '127.0.0.1', port, strictPort: true,
        proxy: { '/api': daemon.baseUrl, '/ws': { target: daemon.wsUrl.replace(/\/ws$/, ''), ws: true } },
      },
    });
    web = await startWeb(0);
    const port = web.httpServer.address().port;
    const origin = 'http://127.0.0.1:' + port;
    async function open() {
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      pages.push(page);
      page.setDefaultTimeout(6000);
      page.on('pageerror', error => errors.push(error.name));
      page.on('console', message => {
        if (message.type() !== 'error') return;
        if (expectedDenial && message.text().includes(expectedDenial)) return;
        errors.push(message.type());
      });
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const token = f.store.createHumanSession('test-window').token;
      await page.goto(origin + '/#token=' + encodeURIComponent(token));
      await page.getByText('测试任务A', { exact: true }).first().waitFor();
      return page;
    }
    const click = (p, t) => p.getByText(t, { exact: true }).first().click();
    const seen = (p, t) => p.getByText(t).first().waitFor();
    const a = await open();
    const address = a.getByLabel('PR / MR 地址');
    await click(a, '测试任务A');
    await click(a, '追踪 PR / MR');
    if (mode === 'disabled') {
      await seen(a, '变更审批未启用');
      assert.ok(await a.getByText('开始追踪').isDisabled());
      await shot(a, 'notice');
      assert.deepEqual(errors, []);
      console.log(prefix, 'PASS');
      return;
    }
    const b = await open();
    await b.getByTitle('切换明暗主题').click();
    await click(b, '个人助理');
    const draft = b.getByLabel('向个人助理发送消息');
    await draft.fill('草稿未发送');
    await address.fill(f.input.url);
    await a.keyboard.press('Escape');
    await click(a, '测试任务B');
    await click(a, '追踪 PR / MR');
    assert.equal(await address.inputValue(), '');
    await a.getByLabel('合入执行者').click();
    await seen(a, '改名后的执行者');
    await a.keyboard.press('Escape');
    await a.keyboard.press('Escape');
    await click(a, '测试任务A');
    await click(a, '追踪 PR / MR');
    assert.equal(await address.inputValue(), f.input.url);
    await a.getByLabel('合入执行者').click();
    const option = a.getByRole('option').first();
    assert.ok((await option.innerText()).includes(f.original.name));
    await option.click();
    await click(a, '开始追踪');
    await seen(b, mode === 'external' ? '待本人授权合入' : '待本人审批');
    await click(b, '核对原始报告与变更详情');
    const button = mode === 'external' ? '本人授权自动合入' : '本人 Approve';
    await seen(b, button);
    await shot(b, 'decision');
    assert.equal(f.writes.length, 0);
    if (mode === 'retry' || mode === 'busy') {
      const resolve = f.broker.resolve;
      const read = f.config.read;
      let finish;
      if (mode === 'retry') {
        f.broker.resolve = scope => scope.action === 'approve' ? undefined : resolve(scope);
        expectedDenial = '403';
      } else {
        // Hold an actual HTTP refresh open until the second window sees a conflict.
        let started;
        const waiting = new Promise(resolve => { started = resolve; });
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        f.config.read = async req => { started(); await gate; return read(req); };
        const pending = f.client.refreshChange(f.store.listChanges()[0].change.id);
        finish = async () => { release(); await pending; };
        await waiting;
        expectedDenial = '409';
      }
      await click(b, button);
      await seen(b, '本次请求未获准');
      expectedDenial = false;
      f.broker.resolve = resolve;
      f.config.read = read;
      await finish?.();
      await click(b, '刷新核对');
      await b.getByText('本次请求未获准').waitFor({ state: 'hidden' });
      assert.equal(f.writes.length, 0);
    }
    if (mode === 'ci' || mode === 'review') {
      const authorize = f.config.authorize;
      f.config.authorize = async grant => {
        if (mode === 'ci') f.state.checks = 'failed';
        else f.state.review = false;
        return authorize(grant);
      };
    }
    if (mode === 'offline') {
      const authorize = f.config.authorize;
      f.config.authorize = async grant => {
        const send = await authorize(grant);
        return async req => {
          const result = await send(req);
          if (req.method === 'POST') {
            f.state.denied = true;
            throw new Error('lost response');
          }
          return result;
        };
      };
    }
    await click(b, button);
    if (mode === 'ci' || mode === 'review') {
      for (const page of pages) await seen(page, '平台拒绝写入');
      await shot(b, 'blocked');
      assert.equal(f.writes.length, 0);
      assert.deepEqual(errors, []);
      console.log(prefix, 'PASS');
      return;
    }
    if (mode === 'offline') {
      await seen(a, '平台结果待核实');
      await shot(a, 'unknown');
      assert.equal(f.writes.length, 1);
      for (const ws of daemon.wss.clients) ws.terminate();
      await web.close();
      f.state.denied = false;
      daemon = (await f.restart()).server;
      web = await startWeb(port);
    }
    await seen(a, '已批准，等待检查');
    await seen(b, '已批准，等待检查');
    const roles = () => f.writes.map(w => w.role);
    const expected = mode === 'external' ? [] : ['human'];
    assert.deepEqual(roles(), expected);
    await shot(a, 'waiting');
    if (mode === 'revoked') f.state.approved = false;
    if (mode === 'stale') f.state.head = 'd'.repeat(40);
    f.state.checks = 'passed';
    f.state.rules = true;
    const blocked = mode === 'revoked' ? '合入受阻' : mode === 'stale' ? '审批已失效' : '';
    for (const page of pages) await seen(page, blocked || '合入者 worker');
    if (!blocked) {
      expected.push('executor');
      await seen(a, '已由 worker 合入');
    }
    assert.deepEqual(roles(), expected);
    assert.equal(await draft.inputValue(), '草稿未发送');
    assert.equal(await a.locator('html').getAttribute('data-theme'), 'light');
    assert.equal(await b.locator('html').getAttribute('data-theme'), 'dark');
    await shot(a, 'task');
    await shot(b, 'assistant');
    await a.keyboard.press('Escape');
    await click(a, '测试任务B');
    await seen(a, '追踪 PR / MR');
    assert.equal(await a.locator('section[aria-label="变更审批"] article').count(), 0);
    assert.deepEqual(errors, []);
    console.log(prefix, 'PASS', roles());
  } catch (error) {
    for (const [i, page] of pages.entries()) {
      await shot(page, 'failure-' + i);
      console.log((await page.locator('body').innerText()).slice(-600));
    }
    throw error;
  } finally {
    await Promise.all(pages.map(page => page.close()));
    for (const ws of daemon.wss.clients) ws.terminate();
    await Promise.all([web?.close(), f.close()]);
  }
}

try {
  for (const kind of ['github', 'gitlab']) {
    for (const mode of ['pending', 'external', 'revoked', 'stale', 'ci', 'review', 'offline']) await scenario(kind, mode);
  }
  await scenario('github', 'retry');
  await scenario('github', 'busy');
  await scenario('github', 'disabled');
} finally {
  await browser.close();
}
