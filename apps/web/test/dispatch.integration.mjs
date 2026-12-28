// Run after npm run build with node --import tsx apps/web/test/dispatch.integration.mjs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { QuestClient } from '@quest/client';
import { preview } from 'vite';
import { startDaemonServer } from '../../daemon/src/server.ts';
import { QuestStore } from '../../daemon/src/store.ts';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const button = (scope, name) => scope.getByRole('button', { name, exact: typeof name === 'string' });
const panel = (page) => page.getByRole('region', { name: '任务委派' });
const record = (page, title) => panel(page).getByRole('article').filter({
  has: page.getByRole('heading', { name: title, exact: true }),
});
const chat = (page) => page.getByLabel('向测试助理发送消息');
const history = (page) => button(page, /委派记录/).click();

async function until(check, message) {
  for (let index = 0; index < 150; index++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(message);
}

async function run(browser, theme) {
  const dir = await mkdtemp(join(tmpdir(), 'quest-e2e-'));
  const rootPath = join(dir, '测试 project');
  await mkdir(rootPath);
  const starts = [];
  const turns = [];
  const errors = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let offset = 0;
  const now = () => Date.now() + offset;
  const store = new QuestStore({ dbPath: join(dir, 'isolated.db'), now });
  const runtime = {
    kind: 'codex',
    async start(task, role, callbacks, _thread, _model, tools, options) {
      if (options?.executionPolicy === 'assistant_restricted') {
        assert.equal(tools, undefined);
        assert.notEqual(task.cwd, rootPath);
        return { async sendTurn() { return '单条方案'; }, stop() {} };
      }
      starts.push([task.id, role.id]);
      assert.equal(task.cwd, rootPath);
      return {
        async sendTurn(prompt) {
          turns.push({ id: task.id, roleId: role.id, prompt });
          if (task.title === '并发派发') await hold;
          if (task.title.startsWith('结果未知')) throw new Error('synthetic lost response');
          callbacks.onStatus('idle');
          return '已收到委派';
        },
        stop() {},
      };
    },
  };
  let server;
  let web;
  let client;
  const pages = [];
  const shot = async (name) => {
    if (process.env.QUEST_SCREENSHOTS && pages[0]) {
      await pages[0].screenshot({ path: join(process.env.QUEST_SCREENSHOTS, theme + '-' + name + '.png') });
    }
  };
  try {
    server = await startDaemonServer({
      store, port: 0, credentialsPath: join(dir, 'empty.json'), now, approvalSweepIntervalMs: 100,
      runtimes: { codex: runtime, acp: { ...runtime, kind: 'acp' }, 'pi-rpc': { ...runtime, kind: 'pi-rpc' } },
      probeAvailability: async (role) => ({
        roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind,
        command: 'fixture', status: 'available', checkedAt: now(), detail: 'synthetic',
      }),
    });
    client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    const { conversation } = await client.setupAssistant({ name: '测试助理', runtimeKind: 'codex' });
    const project = await client.bindProject({ name: '演示项目', rootPath });
    const topic = await client.createAssistantTopic({ title: '专题甲', projectIds: [project.id] });
    for (const conv of [conversation, topic]) {
      await client.sendAssistantMessage(conv.id, { content: 'PRIVATE_CHAT' });
    }
    const grants = await client.listAgentGrants();
    web = await preview({
      root, configFile: false,
      preview: {
        host: '127.0.0.1', port: 0,
        proxy: { '/api': server.baseUrl, '/ws': { target: server.baseUrl, ws: true } },
      },
    });
    async function open() {
      const page = await browser.newPage({ viewport: { width: 1500, height: 980 } });
      pages.push(page);
      page.setDefaultTimeout(8000);
      page.on('pageerror', (err) => errors.push(err.name));
      page.on('response', (response) => {
        const path = new URL(response.url()).pathname;
        if (response.status() >= 400 && !(response.status() === 409 && path.endsWith('/resume'))) {
          errors.push([response.status(), path]);
        }
      });
      await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }));
      await page.addInitScript((token) => sessionStorage.setItem('quest.humanToken', token), server.token);
      await page.goto(web.resolvedUrls.local[0]);
      await page.getByTitle('已连接本地服务').waitFor();
      if (theme === 'dark') await page.getByTitle('切换明暗主题').click();
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
      await button(page, /测试助理/).first().click();
      await chat(page).waitFor();
      return page;
    }
    const page = await open();
    const peer = await open();
    const getDispatch = async (title) =>
      (await client.getAssistantState()).dispatches.find((item) => item.input.title === title);
    async function request(title, body = '只投递给选定成员') {
      if (await panel(page).isVisible()) await button(panel(page), '返回对话').click();
      const source = page.locator('.group').filter({ has: page.getByText('单条方案', { exact: true }) }).last();
      await button(source, '发起委派').click();
      const description = page.getByLabel('任务描述与投递内容');
      assert.equal(await description.inputValue(), '单条方案');
      await page.getByLabel('任务标题').fill(title);
      await description.fill(body);
      await button(page, '委派项目').click();
      await page.getByRole('option', { name: /演示项目/ }).click();
      await button(panel(page), /Codex/).first().click();
      await button(panel(page), '开发').click();
      await button(panel(page), /Antigravity/).first().click();
      assert.ok(await button(page, '申请人工审批').isDisabled());
      await page.getByRole('radio', { name: /role-codex/ }).check();
      await button(page, '申请人工审批').click();
      const card = record(page, title);
      await button(card, '批准此申请').waitFor();
      assert.ok((await card.innerText()).includes(body));
      return card;
    }
    const approve = async (card) => {
      await button(card, '批准此申请').click();
      await button(card, '继续派发').waitFor();
    };

    await chat(page).fill('默认草稿');
    await button(page, /专题甲/).click();
    const body = '长正文'.repeat(110) + 'END';
    const title = '并发派发';
    const main = await request(title, body);
    await shot('review');
    const first = await getDispatch(title);
    assert.equal(first.conversationId, topic.id);
    const source = (await client.getAssistantState()).messagesByConversation[topic.id]
      .find((message) => message.id === first.input.sourceMessageId);
    assert.equal(source.content, '单条方案');
    await button(panel(page), '返回对话').click();
    await chat(page).fill('批准');
    await button(page, '发送').click();
    await page.getByText('批准', { exact: true }).waitFor();
    await chat(page).fill('专题草稿');
    await history(page);
    await history(peer);
    const other = record(peer, title);
    await button(other, '批准此申请').waitFor();
    assert.equal((await client.listOperationApprovals()).find((a) => a.id === first.approvalId).status, 'pending');
    assert.equal((await client.getSnapshot()).tasks.length, 0);
    for (const socket of server.wss.clients) socket.terminate();
    await peer.getByTitle('正在连接本地服务…').waitFor();
    await approve(main);
    await peer.getByTitle('已连接本地服务').waitFor();
    await button(other, '继续派发').waitFor();
    assert.equal((await client.getSnapshot()).tasks.length, 0);
    assert.equal(starts.length, 0);
    // Hold both HTTP requests at the browser boundary and forward both to the real daemon.
    let arrived = 0;
    for (const tab of pages) {
      await tab.route('**/dispatches/*/resume', async (route) => {
        arrived++;
        await until(() => arrived === 2, 'second resume never arrived');
        await route.continue();
      }, { times: 1 });
    }
    await Promise.all([button(main, '继续派发').click(), button(other, '继续派发').click()]);
    await until(() => turns.length === 1, 'target did not receive its first turn');
    const active = await getDispatch(title);
    assert.equal(arrived, 2);
    assert.equal(active.status, 'dispatching');
    assert.deepEqual(starts, [[active.taskId, 'role-codex']]);
    assert.ok(turns[0].prompt.includes(body));
    assert.doesNotMatch(turns[0].prompt, /PRIVATE_CHAT|专题草稿|默认草稿/);
    const snap = await client.getSnapshot();
    assert.equal(snap.tasks.length, 1);
    const messages = snap.messagesByTask[active.taskId].filter((message) => message.kind === 'user');
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].targetRoleIds, ['role-codex']);
    assert.equal(messages[0].content, body);
    assert.equal(messages[0].deliveries.length, 1);
    await client.updateTaskSteps(active.taskId, { steps: [{ title: '核对步骤', status: 'in_progress' }] });
    await main.getByText(/核对步骤/).waitFor();
    await button(main, /打开原任务/).click();
    await page.getByTitle('收起面板 (Esc)').click();
    await button(panel(page), '返回对话').click();
    assert.equal(await chat(page).inputValue(), '专题草稿');
    await button(page, /默认对话/).click();
    assert.equal(await chat(page).inputValue(), '默认草稿');
    console.log(theme, 'PASS long message, approval, WS reconnect, concurrent resume, progress and drafts');

    const busy = await request('目录占用');
    await approve(busy);
    await button(busy, '继续派发').click();
    await busy.getByText(/项目目录忙，审批未被使用/).waitFor();
    assert.doesNotMatch(await busy.innerText(), /Quest API/);
    const waiting = await getDispatch('目录占用');
    assert.equal(waiting.conversationId, conversation.id);
    assert.equal((await client.listOperationApprovals()).find((a) => a.id === waiting.approvalId).status, 'approved');
    assert.equal((await client.getSnapshot()).tasks.length, 1);
    await shot('busy');
    release();
    await other.getByText('已派发', { exact: true }).waitFor();
    await button(busy, '继续派发').click();
    await busy.getByText('已派发', { exact: true }).waitFor();
    assert.equal(turns.length, 2);
    await button(page, /专题甲/).click();
    await history(page);
    await main.waitFor();
    assert.equal(await record(page, '目录占用').count(), 0);
    await button(page, /默认对话/).click();
    await history(page);
    await busy.waitFor();
    await main.waitFor();
    await shot('progress');
    console.log(theme, 'PASS directory busy, manual retry and topic isolation');

    for (const [name, status] of [['拒绝申请', '已拒绝'], ['撤销申请', '已撤销'], ['过期申请', '已过期']]) {
      const card = await request(name);
      if (name === '拒绝申请') await button(card, '拒绝').click();
      else {
        await approve(card);
        if (name === '撤销申请') await button(card, '撤销批准').click();
        else offset += 25 * 3600_000;
      }
      await card.getByText(status, { exact: true }).first().waitFor();
      await record(peer, name).getByText(status, { exact: true }).first().waitFor();
      assert.equal(await button(card, '继续派发').count(), 0);
    }
    assert.equal((await client.getSnapshot()).tasks.length, 2);
    assert.equal(turns.length, 2);
    assert.deepEqual(await client.listAgentGrants(), grants);
    console.log(theme, 'PASS rejection, revocation, expiry and no extra grants');

    async function refreshHistory() {
      await page.reload();
      if (theme === 'dark') await page.getByTitle('切换明暗主题').click();
      await page.getByTitle('已连接本地服务').waitFor();
      await history(page);
    }
    for (const [action, decision] of [['confirm_delivered', '确认已投递'], ['cancel', '取消投递']]) {
      const name = '结果未知 · ' + decision;
      const uncertain = await request(name);
      const mirror = record(peer, name);
      await approve(uncertain);
      await button(uncertain, '继续派发').click();
      await uncertain.getByText(/无法确认收件人是否已执行/).waitFor();
      await mirror.getByText(/派发中断/).waitFor();
      await shot('uncertain');
      await refreshHistory();
      await uncertain.getByText(/派发中断/).waitFor();
      assert.equal(await button(uncertain, '继续派发').count(), 0);
      const before = await getDispatch(name);
      assert.equal(before.errorCode, 'delivery_uncertain');
      await button(uncertain, /打开原任务/).click();
      await page.getByText(/委派结果待核实/).waitFor();
      assert.equal(await button(page, '重新投递').count(), 0);
      await button(page, decision).click();
      const label = '人工' + decision;
      await mirror.getByText(label, { exact: true }).waitFor();
      await page.getByText(label, { exact: true }).first().waitFor();
      assert.equal(await button(page, '重试').count(), 0);
      await page.getByTitle('收起面板 (Esc)').click();
      await uncertain.getByText(label, { exact: true }).waitFor();
      await refreshHistory();
      await uncertain.getByText(label, { exact: true }).waitFor();
      assert.doesNotMatch(await uncertain.innerText(), /派发中断|无法确认收件人|继续派发/);
      assert.equal((await getDispatch(name)).reconciliation, action);
      assert.equal(turns.filter((turn) => turn.id === before.taskId).length, 1);
      assert.equal(starts.filter(([id]) => id === before.taskId).length, 1);
      await shot(action);
      console.log(theme, 'PASS', action, 'two windows, reload and no replay');
    }
    assert.equal(turns.length, 4);
    assert.equal(starts.length, 4);

    const grant = await client.createAgentGrant({
      label: 'ordinary-test', scopeKind: 'quest', allowedOperations: ['task.create'],
    });
    const agent = new QuestClient({ baseUrl: server.baseUrl, token: grant.token });
    const operation = {
      operationId: 'task.create', idempotencyKey: 'ordinary',
      params: { title: '普通建任务', description: '独立审批', roleId: 'role-codex' },
    };
    const { approval } = await agent.executeOperation(operation);
    await button(peer, /待处理审批/).click();
    const ordinary = peer.locator('[data-approval-card="' + approval.id + '"]');
    await button(ordinary, '批准此申请').click();
    await button(peer, /全部记录/).click();
    await ordinary.getByText(/已批准/).first().waitFor();
    await agent.executeOperation({ ...operation, approvalId: approval.id });
    assert.equal((await client.getSnapshot()).tasks.filter((task) => task.title === '普通建任务').length, 1);
    await client.revokeAgentGrant(grant.grant.id);
    agent.disconnect();
    assert.deepEqual(errors, []);
    console.log(theme, 'PASS ordinary task.create and HTTP checks');
  } catch (error) {
    await shot('failure');
    throw error;
  } finally {
    release();
    await Promise.all(pages.map((page) => page.close()));
    web?.httpServer.closeAllConnections();
    await web?.close();
    client?.disconnect();
    await server?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const browser = await chromium.launch({ channel: 'chrome' });
try {
  for (const theme of ['light', 'dark']) await run(browser, theme);
} finally {
  await browser.close();
}
