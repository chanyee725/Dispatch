// Headless checks of the 작업 보드 dashboard and full board.
// Run on request: DRAW_E2E=1 CHROME=/path/to/chrome-headless-shell PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core npm test
// The server gets a scratch HOME and a PATH of fake agent CLIs; it refuses to go on unless its log names its port and workspace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fakeCliBin } from '../fixtures/fake-cli/index.mjs';
import { which } from '../../server/dispatch/cli.js';

const ON = process.env.DRAW_E2E === '1' && process.env.CHROME && process.env.PLAYWRIGHT_CORE;
const SHOTS = process.env.DRAW_SHOTS;
const freePort = () =>
  new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on('error', fail);
  });

const options = { skip: !ON && 'set DRAW_E2E=1, CHROME and PLAYWRIGHT_CORE to run', timeout: 120_000 };

async function withBoard(t, run) {
  const { chromium } = await import(pathToFileURL(join(process.env.PLAYWRIGHT_CORE, 'index.mjs')).href);
  const repo = mkdtempSync(join(tmpdir(), 'draw-board-'));
  const home = mkdtempSync(join(tmpdir(), 'draw-board-home-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q');
  writeFileSync(join(repo, 'README'), 'scratch\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const ws = join(repo, 'ws');
  mkdirSync(ws);
  mkdirSync(join(ws, 'alpha'));
  mkdirSync(join(ws, 'beta'));

  const fake = fakeCliBin({ scenario: [{ type: 'system', subtype: 'init', session_id: 'fake-board' }, { type: 'result', subtype: 'success' }] });
  const port = await freePort();
  const PATH = `${fake.dir}:${dirname(which('git'))}`;
  const server = spawn(process.execPath, ['server/index.js', ws], {
    env: { HOME: home, DRAW_PORT: String(port), DRAW_WORKSPACE_WATCH: 'poll', ...fake.env, PATH, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? 'child' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  const BASE = `http://127.0.0.1:${port}`;
  let browser;
  let page;
  let step = 'server start';
  const at = (s) => { step = s; };
  t.after(async () => {
    await browser?.close();
    server.kill();
    fake.cleanup();
    rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  try {
    for (let i = 0; i < 100 && !log.includes('workspace'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(log.includes(`http://127.0.0.1:${port}/`) && log.includes(`workspace ${ws}`), `unexpected server log: ${log}`);
    const call = async (m, u, b) => {
      const res = await fetch(BASE + u, { method: m, headers: { 'content-type': 'application/json', 'x-drawing': '1' }, body: b && JSON.stringify(b) });
      const body = await res.json();
      assert.ok(res.ok, `${m} ${u}: ${JSON.stringify(body)}`);
      return body;
    };

    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME });
    const errors = [];
    page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('pageerror', (e) => errors.push(String(e.stack).slice(0, 400)));
    await run({ at, call, page, BASE, fake });
    assert.deepEqual(errors, []);
  } catch (e) {
    const shot = join(tmpdir(), `dispatch-board-fail-${Date.now()}.png`);
    await page?.screenshot({ path: shot, fullPage: true }).catch(() => {});
    throw new Error(`[step: ${step}] ${e.message}\nscreenshot: ${shot}\nserver log tail:\n${log.slice(-1500)}`, { cause: e });
  }
}

test('right task card shows live ETA beside the owner', options, (t) =>
  withBoard(t, async ({ at, call, page, BASE }) => {
    at('seed right-card tasks');
    const add = (body) => call('POST', '/api/tasks', body);
    await call('POST', '/api/providers/claude/login');
    const create = async (role, parent) => (await call('POST', '/api/sessions', {
      items: [{ role, task: 'fixture' }], parent, worktree: false,
    })).sessions[0];
    const lead = await create('lead');
    const implementer = await create('impl', lead.id);
    const reviewer = await create('review', lead.id);
    const active = await add({ title: '진행 작업', stage: 'impl', lead: lead.id, owner: implementer.id, eta_minutes: 4 });
    const missing = await add({ title: '미등록 작업', stage: 'review' });
    const finished = await add({ title: '완료 작업', stage: 'impl', lead: lead.id, owner: reviewer.id, eta_minutes: 4 });
    await add({ id: finished.id, stage: 'done' });
    await page.clock.install({ time: active.etaAt - 4 * 60_000 + 5_000 });
    await page.goto(`${BASE}/dispatch`);

    at('right-card ETA and adjacent owner');
    const card = page.locator('[data-card="tasks"]');
    const rowFor = ({ id }) => card.locator(`[data-row="${id}"]`);
    const row = rowFor(active);
    const eta = row.locator('[data-eta]');
    await eta.filter({ hasText: /^3분 남음$/ }).waitFor();
    const owner = row.getByText(`${implementer.name} · ${implementer.roleName}`, { exact: true });
    assert.equal(await owner.count(), 1, 'the assigned owner is visible');
    const [etaBox, ownerBox] = await Promise.all([eta.boundingBox(), owner.boundingBox()]);
    assert.ok(etaBox && ownerBox, 'ETA and owner are visible');
    assert.equal(ownerBox.y, etaBox.y, 'ETA and owner share a line');
    assert.ok(ownerBox.x >= etaBox.x + etaBox.width && ownerBox.x - etaBox.x - etaBox.width <= 12,
      'owner appears immediately to the right of the ETA');
    assert.equal(await rowFor(missing).locator('[data-eta]').innerText(), 'ETA 미추정');
    assert.equal(await rowFor(missing).getByText('맡은 사람 없음', { exact: true }).count(), 1);

    at('completed task row');
    await card.getByRole('button', { name: '완료 1개' }).click();
    assert.equal(await rowFor(finished).locator('[data-eta]').innerText(), '완료');
    assert.equal(await rowFor(finished).getByText(`${reviewer.name} · ${reviewer.roleName}`, { exact: true }).count(), 1);

    at('deadline crosses without a server update');
    await page.clock.fastForward(5 * 60_000);
    await eta.filter({ hasText: /^1분 지남$/ }).waitFor();
    assert.equal(await owner.count(), 1);
    if (SHOTS) await card.screenshot({ path: join(SHOTS, 'task-board-dashboard.png') });
  }));

test('작업 보드 shows tasks by stage and follows live changes', options, (t) =>
  withBoard(t, async ({ at, call, page, BASE }) => {
    at('seed tasks');
    page.setDefaultTimeout(5000);
    const makeLead = async (folder) => (await call('POST', '/api/sessions', {
      items: [{ role: 'lead', provider: 'claude', task: 'check the board' }], worktree: false, folder,
    })).sessions[0];
    await call('POST', '/api/providers/claude/login');
    const lead = await makeLead('alpha');
    const { sessions: [worker] } = await call('POST', '/api/sessions', {
      items: [{ role: 'impl', task: 'fixture' }], parent: lead.id, worktree: false,
    });
    const { sessions: [reviewer] } = await call('POST', '/api/sessions', {
      items: [{ role: 'review', task: 'fixture' }], parent: lead.id, worktree: false,
    });
    const task = await call('POST', '/api/tasks', { lead: lead.id, title: '로그인 화면 만들기', stage: 'impl', owner: worker.id, eta_minutes: 4 });
    await call('POST', '/api/tasks', { lead: lead.id, title: '결제 검토', stage: 'review', owner: reviewer.id });
    await call('POST', '/api/tasks', { title: '배포 막힘', stage: 'blocked', note: '키가 없어요' });

    await page.clock.install({ time: task.etaAt - 4 * 60_000 + 5_000 });
    await page.goto(`${BASE}/dispatch`);

    const row = page.locator(`[data-row="${task.id}"]`);
    const rowEta = row.locator('[data-eta]');
    await rowEta.filter({ hasText: /^3분 남음$/ }).waitFor();
    await page.clock.fastForward(60_000);
    await rowEta.filter({ hasText: /^2분 남음$/ }).waitFor();

    at('open the board');
    await page.getByRole('button', { name: '전체 보기', exact: true }).click();
    const board = page.locator('[data-board]');
    await board.waitFor();
    const card = (title) => board.locator(`[data-task="${title}"]`);
    await board.locator('[data-stage="impl"]').locator(`[data-task="로그인 화면 만들기"]`).waitFor();
    await board.locator('[data-stage="review"]').locator(`[data-task="결제 검토"]`).waitFor();
    await board.locator('[data-stage="blocked"]').locator(`[data-task="배포 막힘"]`).waitFor();
    // All seven stage columns are there, empty ones included.
    assert.equal(await board.locator('[data-stage]').count(), 7);

    at('owner, lead and ETA');
    const impl = card('로그인 화면 만들기');
    await impl.getByText(`${worker.name} · ${worker.roleName}`, { exact: true }).waitFor();
    assert.equal(await impl.locator('[data-eta]').innerText(), '2분 남음');
    assert.equal(await impl.locator('[data-task-lead]').innerText(), `${lead.name} · ${lead.roleName}`);
    assert.ok(await impl.evaluate(el =>
      el.querySelector('[data-task-lead]').getBoundingClientRect().left >= el.querySelector('[data-eta]').getBoundingClientRect().right
    ), 'lead is to the right of the ETA');
    assert.ok(await impl.locator('[data-bar]').count() >= 1, 'a stage-time bar');
    await card('배포 막힘').getByText('맡은 사람 없음').waitFor();
    await card('결제 검토').getByText(`${reviewer.name} · ${reviewer.roleName}`, { exact: true }).waitFor();
    // The sheet slides in; shoot (and check the width) once it has stopped.
    await page.waitForFunction(() => document.querySelector('[data-slot=sheet-content]').getAnimations().length === 0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'e19b-board.png') });
    // #811 dropped activity toasts (and MODAL_SELECTOR); the open sheet is still a modal dialog.
    assert.equal(await page.locator('[data-slot=sheet-content]').getAttribute('role'), 'dialog', 'the open sheet is a dialog');

    at('blocked reason and capped done column');
    await card('배포 막힘').locator('[data-blocked-reason]').filter({ hasText: '키가 없어요' }).waitFor();
    for (let i = 0; i < 12; i++) await call('POST', '/api/tasks', { title: `끝난 일 ${i}`, stage: 'done' });
    const done = board.locator('[data-stage="done"]');
    await done.getByRole('button', { name: '2개 더 보기' }).waitFor();
    assert.equal(await done.locator('[data-task]').count(), 10);
    assert.equal(await done.locator('[data-eta]').first().innerText(), '완료');
    const toggle = done.getByRole('button', { name: '2개 더 보기' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    assert.equal(await done.locator('[data-task]').count(), 12);
    // #411: the same button stays mounted, keeps focus and flips to 접기.
    const fold = done.getByRole('button', { name: '접기' });
    assert.equal(await fold.getAttribute('aria-expanded'), 'true');
    assert.ok(await fold.evaluate((el) => el === document.activeElement), 'focus stays on the toggle');
    await fold.click();
    assert.equal(await done.locator('[data-task]').count(), 10);
    await done.getByRole('button', { name: '2개 더 보기' }).click();
    assert.equal(await done.locator('[data-task]').count(), 12);

    at('live stage change');
    const testing = await call('POST', '/api/tasks', { id: task.id, stage: 'test', eta_minutes: 4 });
    await board.locator('[data-stage="test"]').locator('[data-task="로그인 화면 만들기"]').waitFor();
    assert.equal(await board.locator('[data-stage="impl"] [data-task]').count(), 0);
    const spans = await card('로그인 화면 만들기').locator('[data-bar]').evaluateAll((els) => els.map((e) => e.getAttribute('data-bar')));
    assert.deepEqual(spans, ['plan', 'impl', 'test']);

    at('live new task');
    await call('POST', '/api/tasks', { title: '문서 정리', stage: 'plan' });
    await board.locator('[data-stage="plan"]').locator('[data-task="문서 정리"]').waitFor();

    at('narrow screen scrolls the board');
    await page.setViewportSize({ width: 600, height: 800 });
    assert.ok(await board.evaluate((e) => e.scrollWidth > e.clientWidth), 'columns scroll sideways instead of squeezing');

    at('close with Esc');
    await page.keyboard.press('Escape');
    await board.waitFor({ state: 'detached' });
    assert.equal(await page.locator('[data-slot=sheet-content]').count(), 0, 'no sheet once it is closed');

    at('dashboard deadline crosses without a server update');
    await page.clock.fastForward(180_000);
    await rowEta.filter({ hasText: /^기한 초과$/ }).waitFor();
    const current = (await call('GET', '/api/tasks')).tasks.find((item) => item.id === task.id);
    assert.equal(current.etaAt, testing.etaAt);

    at('pick the project with two leads');
    const peer = await makeLead('alpha');
    const otherLead = await makeLead('beta');
    const peerTask = await call('POST', '/api/tasks', { lead: peer.id, title: '같은 프로젝트 작업', stage: 'impl' });
    const otherTask = await call('POST', '/api/tasks', { lead: otherLead.id, title: '다른 프로젝트 작업', stage: 'impl' });
    // An assignment with no remaining session and no known project is only visible under 전체.
    const unknown = await call('POST', '/api/tasks', { title: '프로젝트 미상 작업', stage: 'impl' });
    const finished = await call('POST', '/api/tasks', { lead: lead.id, title: '완료한 프로젝트 작업' });
    await call('POST', '/api/tasks', { id: finished.id, stage: 'done' });
    const rowFor = ({ id }) => page.locator(`[data-row="${id}"]`);
    const showDone = () => page.getByRole('button', { name: /^완료 \d+개$/ }).click();
    await page.goto(`${BASE}/#board&folder=alpha`);
    await rowFor(peerTask).waitFor();
    await showDone();
    await rowFor(finished).waitFor();
    assert.equal(await rowFor(otherTask).count(), 0);
    assert.equal(await rowFor(unknown).count(), 0);

    at('removed lead keeps both cards in the selected project after a page reload');
    await call('POST', `/api/sessions/${lead.id}/remove`);
    await page.reload();
    await rowEta.filter({ hasText: /^기한 초과$/ }).waitFor();
    await page.getByRole('button', { name: '전체 보기', exact: true }).click();
    const retained = board.locator('[data-stage="test"]').locator('[data-task="로그인 화면 만들기"]');
    await retained.locator('[data-task-lead]').filter({ hasText: /^종료된 세션$/ }).waitFor();
    await board.locator('[data-stage="done"]').locator('[data-task="완료한 프로젝트 작업"]').waitFor();
    await card('같은 프로젝트 작업').waitFor();
    assert.deepEqual(await retained.locator('[data-bar]').evaluateAll((els) => els.map((el) => el.getAttribute('data-bar'))), spans);
    assert.deepEqual((await call('GET', '/api/tasks')).tasks.find((item) => item.id === task.id), current);
    await page.keyboard.press('Escape');
    await board.waitFor({ state: 'detached' });

    at('the other project excludes retained and unknown cards');
    await page.goto(`${BASE}/#board&folder=beta`);
    await rowFor(otherTask).waitFor();
    await page.getByRole('button', { name: '전체 보기', exact: true }).click();
    await card('다른 프로젝트 작업').waitFor();
    for (const title of ['로그인 화면 만들기', '완료한 프로젝트 작업', '같은 프로젝트 작업', '프로젝트 미상 작업']) {
      assert.equal(await card(title).count(), 0, title);
    }
    await page.keyboard.press('Escape');
    await board.waitFor({ state: 'detached' });

    at('all projects show the retained cards, and explicit removal still works');
    await page.goto(`${BASE}/#board`);
    await row.waitFor();
    await rowFor(unknown).waitFor();
    await showDone();
    await rowFor(finished).waitFor();
    await call('POST', `/api/tasks/${finished.id}/remove`);
    await rowFor(finished).waitFor({ state: 'detached' });
    await row.waitFor();
  }));

test('session board groups by manager and keeps the project task scope', options, (t) =>
  withBoard(t, async ({ at, call, page, BASE }) => {
    at('create managers and sessions through the Dispatch API');
    await call('POST', '/api/providers/claude/login');
    const make = async (role, { folder, parent } = {}) => (await call('POST', '/api/sessions', {
      items: [{ role, model: 'claude-sonnet-5-5', task: 'test' }], worktree: false, folder, parent,
    })).sessions[0];
    const first = await make('lead', { folder: 'alpha' });
    const second = await make('lead', { folder: 'beta' });
    const member = await make('impl', { parent: first.id });
    const nested = await make('review', { parent: member.id });
    const other = await make('impl', { parent: second.id });
    const independent = await make('impl', { folder: 'alpha' });
    const alphaTask = await call('POST', '/api/tasks', { lead: first.id, title: '작업 A', stage: 'impl' });
    const betaTask = await call('POST', '/api/tasks', { lead: second.id, title: '작업 B', stage: 'impl' });

    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`${BASE}/#board`);
    const sessions = page.locator('[data-card="sessions"]');
    const filter = sessions.getByRole('group', { name: '관리자 필터' });
    const pick = (name) => filter.getByRole('button', { name, exact: true });
    const tasks = page.locator('[data-card="tasks"]');
    const row = (task) => tasks.locator(`[data-row="${task.id}"]`);
    const ids = async (root) => (await root.locator('[data-agent]').evaluateAll((cards) =>
      cards.map((card) => card.dataset.agent))).sort();
    const has = async (root, expected) => {
      await root.locator(`[data-agent="${expected[0].id}"]`).waitFor({ state: 'attached' });
      assert.deepEqual(await ids(root), expected.map((session) => session.id).sort());
    };
    await pick('전체').waitFor();
    await row(alphaTask).waitFor();
    await row(betaTask).waitFor();

    at('all sessions are grouped exactly once, with unlinked sessions last');
    const groups = sessions.locator('[data-session-grid]');
    assert.deepEqual((await groups.evaluateAll((lists) => lists.map((list) => list.getAttribute('aria-label')))).slice(0, -1).sort(),
      [first.name, second.name].sort());
    await has(sessions.getByRole('list', { name: first.name, exact: true }), [first, member, nested]);
    await has(sessions.getByRole('list', { name: second.name, exact: true }), [second, other]);
    assert.equal(await groups.last().getAttribute('aria-label'), '관리자 연결 없음');
    await has(groups.last(), [independent]);
    if (SHOTS) await sessions.screenshot({ path: join(SHOTS, 'session-board-managers-wide.png') });

    at('the filter is right of tokens and shows only the selected manager descendants');
    const [tokens, control, card] = await Promise.all([
      sessions.locator('[aria-label="요약"]').getByText(/^토큰/).boundingBox(), filter.boundingBox(), sessions.boundingBox(),
    ]);
    assert.ok(tokens && control && card);
    assert.ok(tokens.x + tokens.width < control.x && Math.abs(tokens.y + tokens.height / 2 - control.y - control.height / 2) <= 1);
    assert.ok(card.x + card.width - control.x - control.width <= 32);
    await pick(first.name).click();
    await has(sessions, [member, nested]);
    assert.equal(await pick(first.name).getAttribute('aria-pressed'), 'true');
    assert.equal(await row(alphaTask).count(), 1);
    assert.equal(await row(betaTask).count(), 1);
    await pick(second.name).click();
    await has(sessions, [other]);
    await pick('전체').click();
    await has(sessions, [first, second, member, nested, other, independent]);

    at('the narrow filter fits and works with the keyboard');
    await page.setViewportSize({ width: 320, height: 800 });
    await pick('전체').focus();
    await page.keyboard.press('Tab');
    const focused = filter.locator('button:focus');
    const chosen = await focused.textContent();
    assert.ok([first.name, second.name].includes(chosen));
    await page.keyboard.press('Enter');
    await has(sessions, chosen === first.name ? [member, nested] : [other]);
    assert.ok(await filter.evaluate((el) => {
      const { right } = el.getBoundingClientRect();
      return el.scrollWidth === el.clientWidth && right <= innerWidth
        && Math.abs(right - el.parentElement.getBoundingClientRect().right) <= 1;
    }));
    if (SHOTS) await sessions.screenshot({ path: join(SHOTS, 'session-board-managers-narrow.png') });
    await pick('전체').focus();
    await page.keyboard.press('Space');
    await has(sessions, [first, second, member, nested, other, independent]);

    at('a removed selection resets to all and reparented members follow their new manager');
    await pick(first.name).click();
    const replacement = await make('lead', { folder: 'alpha' });
    await call('POST', `/api/sessions/${member.id}/parent`, { parent: replacement.id });
    await call('POST', `/api/sessions/${first.id}/remove`);
    await filter.locator('button[aria-pressed="true"]').filter({ hasText: /^전체$/ }).waitFor();
    await has(sessions.getByRole('list', { name: replacement.name, exact: true }), [replacement, member, nested]);
    await pick(replacement.name).click();
    await has(sessions, [member, nested]);

    at('project scope still reaches the task board');
    await page.goto(`${BASE}/#board&folder=alpha`);
    await row(alphaTask).waitFor();
    await row(betaTask).waitFor({ state: 'detached' });
    assert.equal(await sessions.locator(`[data-agent="${other.id}"]`).count(), 0);
  }));

test('parked board work resumes through a fresh card and lead', options, (t) =>
  withBoard(t, async ({ at, call, page, BASE }) => {
    at('create a scratch lead and confirm the blocked reason contract');
    await call('POST', '/api/providers/claude/login');
    const { sessions: [lead] } = await call('POST', '/api/sessions', {
      items: [{ role: 'lead' }], commonPrompt: 'Finish the scratch board work.', worktree: false,
    });
    const task = await call('POST', '/api/tasks', { lead: lead.id, title: '재개할 작업', note: '검토 준비를 마쳤어요' });
    function leadTools(id) {
      const mcp = spawn(process.execPath, ['server/dispatch/mcp.js'], {
        env: { DISPATCH_URL: BASE, DISPATCH_PARENT: id }, stdio: ['pipe', 'pipe', 'inherit'],
      });
      const lines = createInterface({ input: mcp.stdout });
      const replies = lines[Symbol.asyncIterator]();
      t.after(() => { mcp.stdin.end(); lines.close(); mcp.kill(); });
      let request = 0;
      return async (name, args) => {
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++request, method: 'tools/call', params: { name, arguments: args } }) + '\n');
        return JSON.parse((await replies.next()).value).result;
      };
    }
    const tool = leadTools(lead.id);
    const content = reply => {
      assert.ok(!reply.isError, reply.content[0].text);
      return JSON.parse(reply.content[0].text);
    };
    const denied = await tool('set_task', { id: task.id, stage: 'blocked' });
    assert.equal(denied.isError, true);
    const blocked = await tool('set_task', { id: task.id, stage: 'blocked', blocked_reason: '검토 승인을 기다려요' });
    assert.equal(content(blocked).blocked_reason, '검토 승인을 기다려요');

    at('park the blocked card from the full board');
    await page.goto(`${BASE}/dispatch`);
    const board = page.locator('[data-card="tasks"]');
    await board.getByText('검토 승인을 기다려요', { exact: true }).waitFor();
    await board.getByRole('button', { name: '전체 보기' }).click();
    const card = page.locator(`[data-task-id="${task.id}"]`);
    await card.getByText('검토 승인을 기다려요').waitFor();
    await card.getByRole('button', { name: '보류', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '작업 보류' });
    assert.equal(await dialog.getByRole('button', { name: '티켓으로 보류' }).isDisabled(), true);
    await dialog.getByLabel('보류 사유').fill('다음 검토 때 이어가요');
    if (SHOTS) await dialog.screenshot({ path: join(SHOTS, 'park-task-dialog.png') });
    await dialog.getByRole('button', { name: '티켓으로 보류' }).click();
    await card.waitFor({ state: 'detached' });
    await dialog.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: '작업 보드' }).waitFor({ state: 'hidden' });

    at('resume the open ticket and verify a new lead and card');
    const { tickets: [parked] } = await call('GET', '/api/tickets');
    const row = board.locator(`[data-ticket="${parked.id}"]`);
    await row.getByText('다음 검토 때 이어가요').waitFor();
    if (SHOTS) await board.screenshot({ path: join(SHOTS, 'open-board-tickets.png') });
    await row.getByRole('button', { name: '다시 시작' }).click();
    await row.waitFor({ state: 'detached' });
    await board.getByText(task.title, { exact: true }).waitFor();
    const state = await call('GET', '/api/state');
    const next = state.tasks.find(t => t.title === task.title);
    assert.notEqual(next.id, task.id);
    assert.notEqual(next.lead, lead.id);
    assert.ok(state.sessions.some(s => s.id === next.lead && s.canSpawn));
    assert.ok(!state.sessions.some(s => s.id === lead.id));
    assert.equal(state.tickets.find(t => t.id === parked.id).status, 'resumed');
    const transcript = await call('GET', `/api/sessions/${next.lead}/messages`);
    const instruction = transcript.messages.find(m => m.kind === 'user').text;
    assert.ok(instruction.startsWith('Finish the scratch board work.'));
    assert.ok(instruction.includes('검토 준비를 마쳤어요'));

    at('park and resume the same work through lead MCP');
    const nextTool = leadTools(next.lead);
    const saved = content(await nextTool('park_task', { task_id: next.id, reason: '잠시 대기해요' }));
    assert.equal(saved.ticket.status, 'open');
    const listed = content(await nextTool('list_tickets', {}));
    assert.deepEqual(listed.tickets.map(t => t.id), [saved.ticket.id]);
    const resumed = content(await nextTool('resume_ticket', { ticket_id: saved.ticket.id }));
    assert.equal(resumed.ticket.status, 'resumed');
    assert.notEqual(resumed.leadId, next.lead);
  }));

test('named session questions show the recipient and keep only human questions answerable', options, (t) =>
  withBoard(t, async ({ at, call, page, BASE, fake }) => {
    const create = async () => (await call('POST', '/api/sessions', {
      items: [{ role: 'lead', provider: 'claude', task: 'Check the scratch project.' }],
      worktree: false, folder: 'alpha',
    })).sessions[0];
    const finalReply = (text) => writeFileSync(fake.env.FAKE_CLI_SCENARIO, [
      { type: 'system', subtype: 'init', session_id: 'fake-question' },
      { type: 'assistant', message: { id: 'question', content: [{ type: 'text', text }] } },
      { type: 'result', subtype: 'success' },
    ].map(JSON.stringify).join('\n'));

    at('create the recipient and open the board');
    assert.equal((await call('POST', '/api/providers/claude/login')).connected, true);
    const recipient = await create();
    await page.goto(`${BASE}/dispatch`);
    const card = (s) => page.locator(`[data-agent="${s.id}"]`);
    const openChat = async (s) => {
      await card(s).locator('button[data-agent-live]').click();
      const panel = page.locator(`dialog[data-agent-live="${s.id}"]`);
      await panel.getByRole('tab', { name: '대화' }).click();
      return panel;
    };
    await card(recipient).getByText('쉼', { exact: true }).waitFor();

    at('show the recipient in the card, timeline, and live sheet');
    const namedQuestion = `@${recipient.name}: 어느 경로로 할까요?`;
    finalReply(namedQuestion);
    const sender = await create();
    const namedWait = `${recipient.name} 기다림`;
    await card(sender).getByText(namedWait, { exact: true }).waitFor();
    const row = page.locator(`[data-timeline-pane] button[data-row="${sender.name}"]`);
    await row.getByText(namedWait, { exact: true }).waitFor();
    assert.equal(await card(sender).getAttribute('data-look'), null);
    const panel = await openChat(sender);
    await panel.getByText(namedWait, { exact: true }).waitFor();
    await panel.locator('[data-session-tab="chat"]').getByText(namedQuestion, { exact: true }).waitFor();
    assert.equal(await panel.getByRole('region', { name: '답할 것' }).count(), 0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'named-session-question.png') });
    await panel.getByRole('button', { name: '닫기' }).click();

    at('keep the answer card for an unresolved recipient');
    const humanQuestion = '@Unknown: 어느 경로로 할까요?';
    finalReply(humanQuestion);
    const human = await create();
    await card(human).getByText('사람 기다림', { exact: true }).waitFor();
    assert.equal(await card(human).getAttribute('data-look'), 'true');
    const humanPanel = await openChat(human);
    await humanPanel.getByRole('region', { name: '답할 것' }).getByText(humanQuestion, { exact: true }).waitFor();
  }));

async function assignmentFixture({ call, page, BASE }) {
  await call('POST', '/api/providers/claude/login');
  const create = async (role, parent) => (await call('POST', '/api/sessions', {
    items: [{ role, task: 'fixture' }], parent, folder: 'alpha', worktree: false,
  })).sessions[0];
  const lead = await create('lead');
  const owner = await create('impl', lead.id);
  const departed = await create('impl', lead.id);
  const add = (title, assigned) => call('POST', '/api/tasks', { title, lead: lead.id, owner: assigned, stage: 'impl' });
  const named = await add('이름으로 배정', owner.name);
  const byId = await add('ID로 배정', owner.id);
  const missing = await add('담당자 종료', departed.id);
  await call('POST', `/api/sessions/${departed.id}/remove`);
  const state = await call('GET', '/api/state');
  const tasks = state.tasks.map(task => {
    if (task.id === named.id) return { ...task, lead: lead.name, ownerId: undefined };
    if (task.id === byId.id) return { ...task, owner: owner.id, ownerId: undefined };
    return task;
  });
  const ended = { ...missing, id: 'ended-fixture', title: '모두 종료', owner: departed.id, ownerId: undefined, lead: departed.id };
  const snapshot = { ...state, tasks: [...tasks, ended] };
  await page.route(/\/api\/state(?:\?|$)/, route => route.fulfill({ json: snapshot }));
  await page.addInitScript(snapshot => {
    const fetchApp = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (new URL(input instanceof Request ? input.url : input, location.href).pathname !== '/api/events') {
        return fetchApp(input, init);
      }
      const body = new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`));
          init?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        },
      });
      return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    };
  }, snapshot);
  return { BASE, lead, owner, departed, named, byId, missing, ended };
}

test('#155 task assignments render names, roles and ended sessions without UUIDs', options, (t) =>
  withBoard(t, async context => {
    const { at, page } = context;
    page.setDefaultTimeout(5000);
    const { BASE, lead, owner, departed, named, byId, missing, ended } = await assignmentFixture(context);
    const dashboard = page.locator('[data-card="tasks"]');
    const assertAssignments = async (root, selector) => {
      const row = task => root.locator(`[${selector}="${task.id}"]`);
      for (const task of [named, byId]) {
        await row(task).getByText(`${owner.name} · ${owner.roleName}`, { exact: true }).waitFor({ timeout: 3000 });
        await row(task).getByText(`${lead.name} · ${lead.roleName}`, { exact: true }).waitFor({ timeout: 3000 });
      }
      for (const task of [missing, ended]) {
        assert.ok(await row(task).getByText('종료된 세션', { exact: true }).count());
      }
      const rendered = await root.innerText();
      for (const { id } of [lead, owner, departed]) assert.ok(!rendered.includes(id));
    };
    await page.goto(`${BASE}/#board`);
    for (const theme of ['light', 'dark']) {
      at(`#155 ${theme} compact list`);
      await page.emulateMedia({ colorScheme: theme });
      await page.reload();
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
      await assertAssignments(dashboard, 'data-row');
      if (SHOTS) await dashboard.screenshot({ path: join(SHOTS, `task-owner-list-${theme}.png`) });
      at(`#155 ${theme} board and detail`);
      await dashboard.getByRole('button', { name: '전체 보기' }).click();
      const board = page.locator('[data-board]');
      await assertAssignments(board, 'data-task-id');
      if (SHOTS) await board.screenshot({ path: join(SHOTS, `task-owner-board-${theme}.png`) });
      await board.locator(`[data-task-id="${missing.id}"]`).getByRole('button', { name: '보류', exact: true }).click();
      const detail = page.getByRole('dialog', { name: '작업 보류' });
      await detail.getByText('종료된 세션', { exact: true }).waitFor({ timeout: 3000 });
      assert.ok(!(await detail.innerText()).includes(departed.id));
      await detail.getByRole('button', { name: '취소' }).click();
      await detail.waitFor({ state: 'hidden' });
      await board.locator(`[data-task-id="${byId.id}"]`).getByRole('button', { name: '보류', exact: true }).click();
      await detail.getByText(`${owner.name} · ${owner.roleName}`, { exact: true }).waitFor();
      await detail.getByText(`${lead.name} · ${lead.roleName}`, { exact: true }).waitFor();
      const rendered = await detail.innerText();
      assert.ok(!rendered.includes(owner.id) && !rendered.includes(lead.id));
      if (SHOTS) await detail.screenshot({ path: join(SHOTS, `task-owner-detail-${theme}.png`) });
    }
  }));

test('#156 task activation opens the live owner chat or the live lead chat', options, (t) =>
  withBoard(t, async context => {
    const { at, page } = context;
    page.setDefaultTimeout(5000);
    const { BASE, lead, owner, named, byId, missing, ended } = await assignmentFixture(context);
    const dashboard = page.locator('[data-card="tasks"]');
    const panelFor = session => page.locator(`dialog[data-agent-live="${session.id}"]`);
    const chatIsOpen = async (session, theme) => {
      const panel = panelFor(session);
      await panel.getByRole('tab', { name: '대화', selected: true }).waitFor({ timeout: 3000 });
      await panel.locator('[data-session-tab="chat"]').waitFor({ timeout: 3000 });
      if (SHOTS) await panel.screenshot({ path: join(SHOTS, `task-chat-${session.role}-${theme}.png`) });
      await panel.getByRole('button', { name: '닫기', exact: true }).click();
    };
    await page.goto(`${BASE}/#board`);
    const showBoard = dashboard.getByRole('button', { name: '전체 보기' });
    const board = page.locator('[data-board]');
    const row = task => dashboard.locator(`[data-row="${task.id}"]`);
    const card = task => board.locator(`[data-task-id="${task.id}"]`);
    const opener = (root, task) => root.getByRole('button', { name: `${task.title} 대화 열기` });
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.reload();
      at(`#156 ${theme} compact list keyboard opens the owner chat`);
      await opener(row(byId), byId).press('Enter', { timeout: 3000 });
      await chatIsOpen(owner, theme);
      await opener(row(byId), byId).and(page.locator(':focus')).waitFor();

      at(`#156 ${theme} compact list pointer resolves a stored name`);
      await row(named).locator('[data-eta]').click();
      await chatIsOpen(owner, theme);

      at(`#156 ${theme} card actions stay independent`);
      await showBoard.click();
      await card(missing).getByRole('button', { name: '보류', exact: true }).click();
      const detail = page.getByRole('dialog', { name: '작업 보류' });
      await detail.waitFor();
      assert.equal(await page.locator('dialog[data-agent-live]').count(), 0);
      await detail.getByRole('button', { name: '취소' }).click();
      await detail.waitFor({ state: 'hidden' });

      at(`#156 ${theme} board pointer opens the lead chat when the owner is gone`);
      await card(missing).locator('[data-eta]').click();
      await chatIsOpen(lead, theme);
      await showBoard.and(page.locator(':focus')).waitFor();

      at(`#156 ${theme} board keyboard opens the owner chat`);
      await showBoard.click();
      await opener(card(byId), byId).press('Space', { timeout: 3000 });
      await chatIsOpen(owner, theme);
      await board.waitFor({ state: 'hidden' });

      at(`#156 ${theme} ended tasks show an explanation`);
      await row(ended).getByText('연결된 세션이 종료됐어요.', { exact: true }).waitFor();
      assert.equal(await row(ended).getByRole('button', { name: /대화 열기/ }).count(), 0);
      await showBoard.click();
      await card(ended).getByText('연결된 세션이 종료됐어요.', { exact: true }).waitFor();
      assert.equal(await card(ended).getByRole('button', { name: /대화 열기/ }).count(), 0);
    }
  }));
