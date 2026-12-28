// 从仓库根目录运行 node apps/web/test/dispatch.browser.mjs。需环境提供 Playwright 与 Chrome。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { tsImport } from 'tsx/esm/api';

const { computeOperationFingerprint, redactParamsForAudit } = await tsImport(
  '../../daemon/src/operations/registry.ts', import.meta.url,
);

const { chromium } = createRequire(import.meta.url)('playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const server = await createServer({
  root, configFile: false, esbuild: { jsx: 'automatic' },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [{
    name: 'isolated-dispatch-fixture', enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/main.tsx')) return "import '../test/dispatchFixture.js';\n" + code;
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome' });
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
    await page.exposeFunction('issueFixtureTicket', (operation) => ({
      paramsFingerprint: computeOperationFingerprint(operation),
      paramsSummary: redactParamsForAudit(operation.params),
    }));
    const errors = [];
    page.on('response', (res) => { if (res.status() >= 400) console.error(res.url()); });
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }));
    page.setDefaultTimeout(5000);
    const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' });
    const click = (name) => button(name).click();
    const panel = page.getByRole('region', { name: '任务委派' });
    const shot = async (name) => {
      if (process.env.QUEST_SCREENSHOTS) await page.screenshot({
        path: process.env.QUEST_SCREENSHOTS + '/' + theme + '-' + name + '.png',
      });
    };
    try {
      await page.goto(server.resolvedUrls.local[0]);
      if (theme === 'dark') await page.getByTitle('切换明暗主题').click();
      await page.getByText('服务未提供回报').waitFor();
      assert.equal(await page.getByRole('complementary', { name: '任务回报' }).count(), 0);
      await click(/委派记录/);
      const reconnect = (mode) => page.evaluate((value) => window.fixture.reconnect(value), mode);
      const approve = button('批准此申请');
      await reconnect('missing');
      await click(/待处理审批/);
      await approve.waitFor();
      assert.ok(await approve.isDisabled());
      assert.ok(await button('拒绝').isEnabled());
      assert.match(await page.locator('[data-approval-card="long-ticket"]').innerText(), /委派记录/);
      await click(/T-1 历史任务/);
      await page.getByTitle('收起面板 (Esc)').waitFor();
      assert.equal(await approve.count(), 3);
      for (const control of await approve.all()) assert.ok(await control.isDisabled());
      await page.getByTitle('收起面板 (Esc)').click();
      await shot('unlinked');
      await reconnect('complete');
      await panel.getByText(/必须可见的末行/).waitFor();
      assert.ok(await approve.isEnabled());
      const visible = await panel.innerText();
      for (const text of ['长正文'.repeat(110), '标题末尾', '分工末尾', 'demo path', '开发', 'model-a', 'high', '复核',
        '唯一初始收件人 · 实现者', '继续派发', '启动该 Agent']) assert.ok(visible.includes(text));
      await shot('complete');
      await reconnect('no-ticket');
      await approve.waitFor({ state: 'detached' });
      await reconnect('unlinked');
      await approve.waitFor();
      assert.ok(await approve.isDisabled());
      await page.evaluate(() => window.fixture.event('pending_approval'));
      await panel.getByText(/必须可见的末行/).waitFor();
      assert.ok(await approve.isEnabled());
      // Hold one valid digest, replace the plan under the same ticket and release the old answer last.
      await page.evaluate(() => {
        const subtle = crypto.subtle;
        const digest = subtle.digest.bind(subtle);
        subtle.digest = async (...args) => {
          subtle.digest = digest;
          window.delayedDigest = new Promise((resolve) => { window.releaseVerification = resolve; })
            .then(() => digest(...args));
          return window.delayedDigest;
        };
      });
      await reconnect('complete');
      await panel.getByText('正在核验完整委派方案…').waitFor();
      assert.ok(await approve.isDisabled());
      assert.ok(await button('拒绝').isEnabled());
      await reconnect('description-tail');
      await panel.getByText(/暂不能批准/).waitFor();
      await page.evaluate(() => {
        window.releaseVerification();
        return window.delayedDigest;
      });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.ok(await approve.isDisabled());
      for (const mode of ['title-tail', 'member-tail', 'masked', 'secret-tail', 'member-secret', 'clipped']) {
        await reconnect(mode);
        await panel.getByText(/暂不能批准/).waitFor();
        assert.ok(await approve.isDisabled());
        assert.doesNotMatch(await panel.innerHTML(), /不可泄露的正文|fakeTailValue|fakeMemberValue/);
        assert.ok(await button('拒绝').isEnabled());
      }
      await shot('blocked');
      await page.evaluate(() => {
        const subtle = crypto.subtle;
        const digest = subtle.digest.bind(subtle);
        subtle.digest = async () => {
          subtle.digest = digest;
          throw new Error('fixture: digest unavailable');
        };
      });
      await reconnect('complete');
      await panel.getByText(/暂不能批准/).waitFor();
      assert.ok(await approve.isDisabled());
      assert.deepEqual(await page.evaluate(() => window.calls), []);
      await click('拒绝');
      await panel.getByText(/已拒绝/).first().waitFor();
      assert.deepEqual(await page.evaluate(() => window.calls), [['resolve', 'long-ticket', false]]);
      await reconnect('ordinary');
      await approve.waitFor();
      assert.ok(await approve.isEnabled());
      await page.reload();
      if (theme === 'dark') await page.getByTitle('切换明暗主题').click();
      await click(/委派记录/);
      await reconnect('complete');
      await click('批准此申请');
      await button('继续派发').waitFor();
      await page.evaluate(() => {
        const subtle = crypto.subtle;
        const digest = subtle.digest.bind(subtle);
        subtle.digest = async (...args) => {
          subtle.digest = digest;
          await new Promise((resolve) => { window.releaseVerification = resolve; });
          return digest(...args);
        };
      });
      await reconnect('complete');
      await panel.getByText('正在核验完整委派方案…').waitFor();
      assert.equal(await button('继续派发').count(), 0);
      await click(/专题甲/);
      await reconnect('description-tail');
      await click(/委派记录/);
      await panel.getByText(/暂不能批准/).waitFor();
      await page.evaluate(() => window.releaseVerification());
      for (const mode of ['description-tail', 'title-tail', 'member-tail', 'secret-tail']) {
        await reconnect(mode);
        await panel.getByText(/暂不能批准/).waitFor();
        assert.equal(await button('继续派发').count(), 0);
      }
      assert.deepEqual(await page.evaluate(() => window.calls), [['resolve', 'long-ticket', true]]);
      assert.deepEqual(errors, []);
      console.log(theme, 'full fingerprint, delayed digest, long, missing, masked, reconnect, ordinary PASS');
      for (const outcome of ['success', 'reject', 'revoke', 'expire', 'failed', 'interrupted', 'archive', 'default']) {
        await page.goto(server.resolvedUrls.local[0]);
        if (theme === 'dark') await page.getByTitle('切换明暗主题').click();
        await page.locator('[data-theme="' + theme + '"]').first().waitFor();
        const chat = page.getByLabel('向助理发送消息');
        await chat.fill('私人草稿');
        await button('发起委派').last().click();
        const title = page.getByLabel('任务标题');
        const body = page.getByLabel('任务描述与投递内容');
        await title.fill('默认草稿');
        if (outcome === 'default') {
          await click('委派项目');
          await page.getByRole('option', { name: /示例项目/ }).click();
          await click(/实现者/);
          await page.getByRole('radio', { name: /实现者/ }).check();
          await click('申请人工审批');
          await button('批准此申请').waitFor();
          assert.equal(await page.evaluate(() => window.calls[0][1]), 'assistant-default');
          await click('返回对话');
          await button('发起委派').first().click();
          await title.fill('断开测试');
          await click('委派项目');
          await page.getByRole('option', { name: /示例项目/ }).click();
          await click(/实现者/);
          await page.getByRole('radio', { name: /实现者/ }).check();
          await page.evaluate(() => window.fixture.disconnectApi());
          await click('申请人工审批');
          await panel.getByText(/测试连接中断/).waitFor();
          assert.equal(await page.evaluate(() => window.calls.length), 1);
          assert.equal(await title.inputValue(), '断开测试');
          assert.deepEqual(errors, []);
          console.log(theme, outcome, 'PASS');
          continue;
        }
        await click(/专题甲/);
        await button('发起委派').last().click();
        assert.equal(await title.inputValue(), '');
        assert.equal(await body.inputValue(), 'topic 方案');
        await title.fill('测试任务');
        await body.fill('仅发送这句');
        await click('委派项目');
        await page.getByRole('option', { name: /示例项目/ }).click();
        await click(/实现者/);
        await click('开发');
        await click(/核查员/);
        assert.ok(await button('申请人工审批').isDisabled());
        await page.getByRole('radio', { name: /核查员/ }).check();
        await click('移除成员 核查员');
        assert.ok(await button('申请人工审批').isDisabled());
        await click(/核查员/);
        await page.getByRole('radio', { name: /实现者/ }).check();
        if (outcome === 'success') await shot('form');
        await click('申请人工审批');
        await button('批准此申请').waitFor();
        const [[action, id, input]] = await page.evaluate(() => window.calls);
        assert.equal(action, 'request');
        assert.equal(id, 'topic');
        assert.ok(input.clientMsgId);
        assert.deepEqual({ ...input, clientMsgId: '' }, {
          clientMsgId: '', sourceMessageId: 'source', title: '测试任务', description: '仅发送这句',
          projectId: 'p', targetRoleId: 'dev', members: [{ roleId: 'dev', responsibility: '开发' }, { roleId: 'review' }],
        });
        assert.doesNotMatch(await panel.innerText(), /历史委派/);
        await click('返回对话');
        await chat.fill('批准');
        await click('发送');
        await click(/委派记录/);
        assert.equal(await button('继续派发').count(), 0);
        if (outcome === 'archive') {
          await page.evaluate(() => window.fixture.archive());
          await panel.getByText(/仅可查看/).waitFor();
          assert.equal(await button('批准此申请').count(), 0);
          await click(/长期讨论/);
          await click(/委派记录/);
          await panel.getByText('测试任务').first().waitFor();
          assert.equal(await button('批准此申请').count(), 0);
          assert.equal(await page.evaluate(() => window.calls.length), 2);
          assert.deepEqual(errors, []);
          console.log(theme, outcome, 'PASS');
          continue;
        }
        await click(outcome === 'reject' ? '拒绝' : '批准此申请');
        if (outcome === 'reject') {
          await panel.getByText('已拒绝').first().waitFor();
        } else {
          await button('继续派发').waitFor();
          if (outcome === 'success') {
            await shot('approval');
            await click('继续派发');
            await click(/长期讨论/);
            await click(/委派记录/);
            await button('继续派发').waitFor();
            assert.ok(await button('继续派发').isDisabled());
            await page.evaluate(() => window.fixture.finish());
            await panel.getByText(/已完成 1\/1 步/).waitFor();
            await page.evaluate(() => window.fixture.failSession());
            await panel.getByText(/运行时中止/).waitFor();
            await shot('progress');
            for (const [code, content, other] of [['T-2', '仅发送这句', '历史内容'], ['T-1', '历史内容', '仅发送这句']]) {
              await click(new RegExp('打开原任务 ' + code));
              await page.getByTitle('收起面板 (Esc)').waitFor();
              const task = page.locator('.fixed').filter({ has: page.getByTitle('收起面板 (Esc)') }).last();
              assert.ok((await task.innerText()).includes(content));
              assert.ok(!(await task.innerText()).includes(other));
              await page.getByTitle('收起面板 (Esc)').click();
              await panel.waitFor();
            }
            await click('返回对话');
            assert.equal(await chat.inputValue(), '私人草稿');
            await button('发起委派').last().click();
            assert.equal(await title.inputValue(), '默认草稿');
            await click(/已归档专题/);
            await click('存档乙');
            assert.equal(await button('发起委派').count(), 0);
            await click(/委派记录/);
            assert.doesNotMatch(await panel.innerText(), /测试任务/);
          } else if (outcome === 'revoke') {
            await click('撤销批准');
            await panel.getByText(/已撤销/).first().waitFor();
          } else if (outcome === 'expire') {
            await page.evaluate(() => window.fixture.update('expired'));
            await panel.getByText(/已过期/).first().waitFor();
          } else {
            await page.evaluate((status) => window.fixture.event(status, { errorCode: 'fixture_error' }), outcome);
            await panel.getByText('fixture_error').waitFor();
          }
        }
        assert.equal(await button('继续派发').count(), 0);
        const calls = await page.evaluate(() => window.calls);
        assert.deepEqual(calls.map(([kind]) => kind), ['request', 'chat', 'resolve',
          ...(outcome === 'success' ? ['resume'] : outcome === 'revoke' ? ['revoke'] : [])]);
        assert.deepEqual(errors, []);
        console.log(theme, outcome, 'PASS');
      }
    } catch (error) {
      await shot('failure');
      console.error(errors, (await page.locator('body').innerText()).slice(-850));
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
