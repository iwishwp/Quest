// 联调共享包后运行 node --import tsx apps/web/test/reports.integration.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
const button = (scope, name) => scope.getByRole('button', { name });
const detail = (page) => page.getByRole('region', { name: '回报详情' });
const group = (page, name) => page.getByRole('region', { name, exact: true });
const chat = (page) => page.getByLabel('向测试助理发送消息');
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(40);
  }
  assert.fail('等待回报状态超时');
}

async function run(browser) {
  const dir = await mkdtemp(join(tmpdir(), 'quest-reports-'));
  const dbPath = join(dir, 'fixture.db');
  let store = new QuestStore({ dbPath });
  const pages = [];
  const turns = [];
  const prompts = [];
  const errors = [];
  const shot = async (page, name) => {
    if (process.env.QUEST_SCREENSHOTS) await page.screenshot({
      path: join(process.env.QUEST_SCREENSHOTS, name + '.png'),
    });
  };
  let releaseAcceptance;
  const acceptanceGate = new Promise((resolve) => { releaseAcceptance = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let failStartTaskId;
  const runtime = {
    kind: 'codex',
    async start(task, role, callbacks, _thread, _model, tools, options) {
      if (options?.executionPolicy === 'assistant_restricted') {
        assert.equal(tools, undefined);
        return { async sendTurn(prompt) {
          prompts.push(prompt);
          if (prompt.includes('等待回报')) await gate;
          if (prompt.includes('等待验收')) await acceptanceGate;
          return '助理回复';
        }, stop() {} };
      }
      if (task.id === failStartTaskId) throw new Error('synthetic startup failure');
      return { async sendTurn(prompt) {
        turns.push([task.id, prompt]);
        if (prompt.includes('请求核对')) await callbacks.onApprovalRequest({
          id: 'check', title: '请核对乙', description: '任务乙操作', trustTier: 'write',
        });
        callbacks.onStatus('idle');
        return '任务回复';
      }, stop() {} };
    },
  };
  let server;
  let web;
  function boot(port = 0) {
    return startDaemonServer({
      store, port, credentialsPath: join(dir, 'synthetic.json'), runtimes: { codex: runtime },
      probeAvailability: async (role) => ({
        roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind,
        command: 'fixture', status: 'available', checkedAt: Date.now(), detail: 'synthetic',
      }),
    });
  }
  try {
    server = await boot();
    const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    const { conversation } = await client.setupAssistant({ name: '测试助理', runtimeKind: 'codex' });
    assert.ok(Array.isArray((await client.getAssistantState()).reports), '需要已接入回报的 Daemon');
    const project = await client.bindProject({ name: '项目', rootPath: dir });
    const topic = await client.createAssistantTopic({ title: '专题甲', projectIds: [project.id] });
    const source = await client.sendAssistantMessage(topic.id, { content: '私聊原文' });
    const members = [{ roleId: 'role-codex' }];
    const dispatch = await client.requestAssistantDispatch(topic.id, {
      clientMsgId: 'dispatch', sourceMessageId: source.id, projectId: project.id, title: '任务甲',
      description: '公开任务', members, targetRoleId: 'role-codex',
    });
    web = await preview({
      root, configFile: false,
      preview: { host: '127.0.0.1', port: 0,
        proxy: { '/api': server.baseUrl, '/ws': { target: server.baseUrl, ws: true } } },
    });
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 1500, height: 980 } });
      pages.push(page);
      page.setDefaultTimeout(8000);
      page.on('pageerror', (err) => errors.push(err.name));
      await page.route('**/favicon.ico', (route) => route.fulfill({ status: 204 }));
      await page.addInitScript((token) => {
        sessionStorage.setItem('quest.humanToken', token);
        sessionStorage.setItem('quest.activeView', 'assistant');
      }, server.token);
      await page.goto(web.resolvedUrls.local[0]);
      await page.getByTitle('已连接本地服务').waitFor();
      if (theme === 'dark') await page.getByTitle('切换明暗主题').click();
      await chat(page).waitFor();
    }
    const [page, peer] = pages;
    await button(peer, /专题甲/).click();
    for (const tab of pages) await button(group(tab, '待审批'), /委派任务/).click();
    await button(detail(page), '批准此申请').click();
    for (const tab of pages) {
      await detail(tab).getByText('已批准，尚未派发', { exact: true }).waitFor();
      await button(detail(tab), '继续派发').waitFor();
    }
    // 默认窗口保留原处续办，专题窗口从历史重新进入同一委派。
    await button(peer, '关闭回报详情').click();
    const sidebar = peer.getByRole('complementary', { name: '任务回报' });
    await sidebar.getByText(/处理历史/).click();
    await button(sidebar, /委派任务/).click();
    await button(detail(peer), '继续派发').waitFor();
    await button(detail(page), '继续派发').scrollIntoViewIfNeeded();
    await shot(page, 'resume-light');
    await shot(peer, 'approved-dark');
    assert.equal(store.getTasks().length, 0);
    assert.equal(turns.length, 0);
    // 两个窗口都点击后再放行，确保服务收到两个真实请求。
    let arrived = 0;
    for (const tab of pages) {
      await tab.route('**/dispatches/*/resume', async (route) => {
        arrived++;
        await until(() => arrived === 2);
        await route.continue();
      }, { times: 1 });
    }
    await Promise.all(pages.map((tab) => button(detail(tab), '继续派发').click()));
    await until(() => store.getAssistantDispatch(dispatch.id)?.status === 'dispatched');
    const { taskId } = store.getAssistantDispatch(dispatch.id);
    for (const tab of pages) {
      await button(detail(tab), /打开原任务.*任务甲/).waitFor();
      assert.equal(await button(detail(tab), '继续派发').count(), 0);
    }
    await button(detail(peer), /打开原任务.*任务甲/).scrollIntoViewIfNeeded();
    await shot(peer, 'dispatched-dark');
    assert.equal(arrived, 2);
    assert.equal(store.getTasks().length, 1);
    assert.deepEqual(turns.map(([id]) => id), [taskId]);
    const deliveries = store.getTaskMessages(taskId).flatMap((m) => m.deliveries ?? []);
    assert.deepEqual(deliveries.map((d) => [d.roleId, d.status]), [['role-codex', 'delivered']]);
    await button(detail(page), /打开原任务.*任务甲/).click();
    await page.getByTitle('收起面板 (Esc)').click();
    await button(detail(page), /打开原任务.*任务甲/).waitFor();
    const second = await client.createTask({ title: '任务乙', description: '任务乙', members, cwd: dir });
    const { adapter } = server.issueAgentToolContext(taskId, 'role-codex');
    await chat(page).fill('等待回报');
    await chat(page).press('Enter');
    await until(() => prompts.some((p) => p.includes('等待回报')));
    await chat(page).fill('未写完的草稿');
    const notices = () => store.getAssistantMessages(conversation.id).filter((m) => m.id.startsWith('notice-'));
    const before = notices().length;
    await adapter.sendMessage({ content: '常规进度', reportKind: 'progress', idempotencyKey: 'step' });
    await adapter.sendMessage({ content: '请确定路线', reportKind: 'decision', idempotencyKey: 'pick' });
    await client.sendMessage(second.id, { content: '请求核对', targetRoleIds: ['role-codex'] });
    await button(group(page, '待审批'), /请核对乙/).waitFor();
    assert.equal(notices().length, before);
    assert.ok(await chat(page).evaluate((el) => document.activeElement === el));
    release();
    await until(() => notices().length > before);
    assert.match(notices().at(-1).content, /请确定路线[\s\S]*请核对乙/);
    assert.doesNotMatch(notices().at(-1).content, /常规进度/);
    assert.equal(await button(group(peer, '待审批'), /请核对乙/).count(), 0);
    for (const tab of pages) await button(group(tab, '待决策'), /请确定路线/).click();
    await page.getByLabel('追问回报').fill('为什么');
    await button(page, '发送追问').click();
    await until(() => prompts.some((p) => p.includes('为什么')));
    assert.match(prompts.at(-1), /请确定路线/);
    assert.doesNotMatch(prompts.at(-1), /私聊原文|请核对乙/);
    for (const socket of server.wss.clients) socket.terminate();
    await page.getByTitle('正在连接本地服务…').waitFor();
    await page.getByTitle('已连接本地服务').waitFor();
    await page.getByLabel('处理意见').fill('选择路线甲');
    await button(page, '确认决定').click();
    await detail(peer).getByText(/处理结果.*选择路线甲/).waitFor();
    await until(() => turns.some(([id, prompt]) => id === taskId && prompt.includes('选择路线甲')));
    assert.equal(await chat(page).inputValue(), '未写完的草稿');
    assert.ok(!store.getTaskMessages(second.id).some((m) => m.content.includes('选择路线甲')));
    await button(group(page, '待审批'), /请核对乙/).click();
    await button(detail(page), '打回修改').click();
    await detail(page).getByText(/已处理/).waitFor();
    await chat(page).fill('等待验收');
    await chat(page).press('Enter');
    await until(() => prompts.some((p) => p.includes('等待验收')));
    const acceptanceNotices = () => notices().filter((m) => m.content.includes('交付验收'));
    await adapter.sendMessage({ content: '交付验收', reportKind: 'acceptance', idempotencyKey: 'accept' });
    await client.updateTaskStatus(taskId, { status: 'done' });
    assert.equal(store.getTask(taskId).status, 'done');
    assert.equal(acceptanceNotices().length, 0);
    releaseAcceptance();
    await until(() => acceptanceNotices().length === 1);
    await client.archiveAssistantConversation(topic.id);
    const port = server.port;
    await server.close();
    store.close();
    store = new QuestStore({ dbPath });
    server = await boot(port);
    await page.reload();
    await button(group(page, '待验收'), /交付验收/).click();
    await shot(page, 'accept-after-restart');
    await button(page, '通过验收').click();
    await detail(page).getByText(/处理结果.*验收通过/).waitFor();
    assert.equal(store.getTaskMessages(taskId).at(-1).content, '验收通过');
    assert.equal(acceptanceNotices().length, 1);
    const returned = await client.createTask({ title: '任务丙', description: '启动失败', members, cwd: dir });
    failStartTaskId = returned.id;
    const member = server.issueAgentToolContext(returned.id, 'role-codex');
    await member.adapter.sendMessage({ content: '验收丙', reportKind: 'acceptance', idempotencyKey: 'review-c' });
    await client.updateTaskStatus(returned.id, { status: 'done' });
    await button(group(page, '待验收'), /验收丙/).click();
    await page.getByLabel('处理意见').fill('补充验证');
    await button(detail(page), '要求修改').click();
    await button(group(page, '进行中'), /退回修改未送达/).click();
    await detail(page).getByText(/退回修改未送达.*核对原任务/).waitFor();
    const notice = page.getByText(/后台回报[\s\S]*退回修改未送达/);
    await notice.scrollIntoViewIfNeeded();
    assert.equal(await notice.count(), 1);
    await shot(page, 'return-undelivered');
    await button(detail(page), /打开任务.*任务丙/).click();
    await page.getByTitle('收起面板 (Esc)').waitFor();
    await page.getByText('验收退回修改：补充验证', { exact: true }).waitFor();
    assert.equal(await button(page, /^(重试|重新投递)$/).count(), 0);
    assert.equal(store.getTask(returned.id).status, 'done');
    assert.ok(!turns.some(([id]) => id === returned.id));
    await page.getByTitle('收起面板 (Esc)').click();
    await chat(page).fill('旧会话草稿');
    await client.revokeCurrentSession();
    await page.locator('#quest-pairing-code').fill(server.bootstrapCode);
    await button(page, '配对并进入').click();
    await button(page, /测试助理/).first().click();
    assert.equal(await chat(page).inputValue(), '');
    assert.equal(await button(group(page, '待验收'), /交付验收/).count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS P1/P2 双窗口并发续办仅一次投递、打开原任务、批量回报、专题隔离、重连、追问、决策、审批、先报验收后完成并归档重启后验收、退回未送达、撤销重配');
  } finally {
    release();
    releaseAcceptance();
    await Promise.all(pages.map((page) => page.close()));
    web?.httpServer.closeAllConnections();
    await web?.close();
    await server?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const browser = await chromium.launch({ channel: 'chrome' });
try {
  await run(browser);
} finally {
  await browser.close();
}
