import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const server = await createServer({
  root, configFile: false, esbuild: { jsx: 'automatic' },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  plugins: [{
    name: 'isolated-report-fixture', enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/main.tsx')) return "import '../test/reportFixture.js';\n" + code;
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome' });
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
    const errors = [];
    await context.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }));
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    const [page, second] = pages;
    for (const p of pages) {
      p.setDefaultTimeout(5000);
      p.on('pageerror', (e) => errors.push(String(e)));
      p.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
      await p.goto(server.resolvedUrls.local[0]);
      if (theme === 'dark') await p.getByTitle('切换明暗主题').click();
    }
    const click = (name, p = page) => p.getByRole('button', { name }).click();
    const chat = page.getByLabel('向助理发送消息');
    const side = page.getByLabel('任务回报', { exact: true });
    const detail = page.getByLabel('回报详情', { exact: true });
    const shot = async (name) => {
      if (process.env.QUEST_SCREENSHOTS) await page.screenshot({
        path: process.env.QUEST_SCREENSHOTS + '/' + theme + '-reports-' + name + '.png',
      });
    };
    try {
      await page.getByLabel('引用此消息').last().click();
      await chat.fill('保留草稿');
      for (const p of pages) await p.evaluate(() => window.reports.burst());
      await side.getByText('选择方案甲').waitFor();
      assert.ok(await chat.evaluate((el) => document.activeElement === el));
      assert.equal(await page.locator('[data-approval-card]').count(), 0);
      for (const p of pages) await p.evaluate(() => window.reports.idle());
      await page.getByText('批量提醒').waitFor();
      await click(/编译完成/);
      await page.getByLabel('追问回报').fill('进度草稿');
      await page.evaluate(() => window.reports.progress());
      await side.getByText('测试完成').waitFor();
      assert.equal(await page.getByLabel('追问回报').inputValue(), '进度草稿');
      await click(/选择方案甲/);
      await click('查看原始回报');
      assert.match(await detail.innerText(), /原始依据甲/);
      assert.doesNotMatch(await detail.innerText(), /原始依据乙/);
      await click(/打开任务 · T-1/);
      await page.getByTitle('收起面板 (Esc)').click();
      await page.getByLabel('追问回报').fill('为什么');
      await click('发送追问');
      await page.getByLabel('处理意见').fill('采用方案甲');
      await shot('decision');
      await click(/专题甲/);
      assert.doesNotMatch(await side.innerText(), /更新状态|验收乙/);
      await click(/长期讨论/);
      await page.evaluate(() => window.reports.reconnect());
      assert.equal(await chat.inputValue(), '保留草稿');
      assert.equal(await page.getByLabel('处理意见').inputValue(), '采用方案甲');
      assert.equal(await page.getByLabel('移除引用').count(), 1);
      await click(/专题甲/, second);
      await click(/选择方案甲/, second);
      await click('确认决定');
      await second.getByText(/处理结果 · 采用方案甲/).waitFor();
      await page.evaluate(() => {
        window.reports.replay();
        window.reports.reconnect();
      });
      await detail.getByText(/处理结果 · 采用方案甲/).waitFor();
      assert.equal(await side.getByLabel('待决策').getByRole('button').count(), 0);
      const calls = await page.evaluate(() => window.calls);
      assert.equal(calls.length, 2);
      assert.equal(calls[0][2].reportId, 'd');
      assert.equal(calls[0][2].quoteMessageIds, undefined);
      assert.equal(calls[1][1], 'd');
      assert.equal(calls[1][2].expectedRevision, 1);
      assert.equal(calls[1][2].action, 'decide');
      await click(/^核对任务乙/);
      await click('查看原始回报');
      assert.match(await detail.innerText(), /原始依据乙/);
      await click(/打开任务 · T-2/);
      await page.getByTitle('收起面板 (Esc)').click();
      await detail.getByText('同意并继续').waitFor();
      await shot('approval');
      await chat.fill('批准');
      await chat.press('Enter');
      await page.waitForFunction(() => window.calls.length === 3);
      const last = await page.evaluate(() => window.calls.at(-1));
      assert.equal(last[0], 'chat');
      assert.equal(last[2].reportId, undefined);
      await click('同意并继续');
      assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), ['task-approval', 'two', 'review', true]);
      await click(/^更新状态/);
      await detail.getByText('批准此申请').waitFor();
      await page.evaluate(() => window.reports.unlink());
      await detail.getByText(/无法核对审批关联/).waitFor();
      assert.equal(await detail.getByText('批准此申请').count(), 0);
      await click(/验收乙/);
      await click('通过验收');
      await detail.getByText(/处理结果 · 通过/).waitFor();
      await click('收起任务回报');
      await page.evaluate(() => window.reports.delay());
      await chat.fill('下一条');
      await chat.press('Enter');
      await page.waitForFunction(() => window.release !== undefined);
      await chat.fill('新内容');
      await chat.fill('下一条');
      await page.getByLabel('引用此消息').first().click();
      await page.evaluate(() => window.release());
      await click(/专题甲/);
      await click(/长期讨论/);
      assert.equal(await chat.inputValue(), '下一条');
      assert.equal(await page.getByLabel('移除引用').count(), 1);
      await page.evaluate(() => window.reports.revoke());
      await page.locator('#quest-pairing-code').fill('synthetic');
      await click('配对并进入');
      await click(/^助理\s*2$/);
      assert.equal(await chat.inputValue(), '');
      assert.equal(await page.getByLabel('移除引用').count(), 0);
      assert.doesNotMatch(await side.innerText(), /选择方案甲/);
      assert.deepEqual(errors, []);
      console.log(theme, 'PASS');
    } catch (err) {
      await shot('failure');
      console.error(errors, await page.locator('body').innerText());
      throw err;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
