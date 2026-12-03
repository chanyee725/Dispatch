// Run after npm run build with DRAW_E2E=1, CHROME and PLAYWRIGHT_CORE.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { AGENT_CLIS, FAKE_MARKER, which } from '../../server/dispatch/cli.js';
import { fakeCliBin, until } from '../fixtures/fake-cli/index.mjs';

const enabled = process.env.DRAW_E2E === '1' && process.env.CHROME && process.env.PLAYWRIGHT_CORE;

async function startProject(root, env) {
  await mkdir(root, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env });
  git('init', '-b', 'develop', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init');
  const address = new URL(execFileSync('bash', ['plugin/scripts/start.sh', root], { env, encoding: 'utf8' }).trim());
  assert.equal(address.protocol, 'http:');
  assert.equal(address.hostname, '127.0.0.1');
  assert.ok(Number(address.port) > 1023 && !['4000', '4330', '36693'].includes(address.port));
  return address.href;
}

test('the fixed shell switches registered boards, protects actions and keeps legacy links', { skip: !enabled, timeout: 65_000 }, async (t) => {
  const { chromium } = await import(pathToFileURL(join(process.env.PLAYWRIGHT_CORE, 'index.mjs')).href);
  const home = await mkdtemp(join(tmpdir(), 'dispatch-sidebar-'));
  const fake = fakeCliBin({ scenario: [
    { type: 'system', subtype: 'init', session_id: 'fake-sidebar' },
    { type: 'result', subtype: 'success' },
  ] });
  const env = {
    ...fake.env, HOME: home, PATH: `${fake.dir}:${dirname(process.execPath)}:${dirname(which('git'))}:/bin`,
    GIT_CONFIG_NOSYSTEM: '1', NODE_TEST_CONTEXT: 'child',
    DRAWING_HOME: process.cwd(), DRAWING_USER_DEFAULTS: '', DISPATCH_PORT: '0', DRAW_PORT: '0',
  };
  await access(join(fake.dir, FAKE_MARKER));
  for (const cli of AGENT_CLIS) assert.equal(which(cli, env.PATH), join(fake.dir, cli));
  const root = join(home, 'personal', 'Dispatch');
  const peerRoot = join(home, 'ws', 'physical-ai', 'sim-client');
  const keeperRoot = join(home, 'ws', 'physical-ai', 'keeper2-bridge');
  const studioRoot = join(home, 'ws', 'physical-ai', 'sim-studio');
  const forgedRoot = join(home, 'forged');
  const legacyRoot = join(home, 'legacy');
  const stop = (project) => execFileSync('bash', ['plugin/skills/dispatch/scripts/stop.sh', project], { env });
  const started = new Set();
  let browser, forged, legacy, replacement, forgedRequests = 0;
  const listen = async (server, port = 0) => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.equal(address.address, '127.0.0.1');
    assert.ok(address.port > 1023 && ![4000, 4330, 36693].includes(address.port));
    return address.port;
  };
  t.after(async () => {
    await browser?.close();
    for (const project of started) stop(project);
    for (const server of [forged, legacy, replacement]) {
      if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    }
    fake.cleanup();
    await rm(home, { recursive: true, force: true });
  });

  const defaults = join(home, '.dispatch', 'drawing.json');
  await mkdir(dirname(defaults));
  await writeFile(defaults, JSON.stringify({
    version: 1,
    prStatus: false,
    workspaces: [{ path: peerRoot }, { path: join(peerRoot, '.dispatch'), name: 'Alias' }, { path: forgedRoot }, { path: legacyRoot }],
  }));
  const base = await startProject(root, env);
  started.add(root);
  const peer = await startProject(peerRoot, env);
  started.add(peerRoot);
  for (const project of [keeperRoot, studioRoot]) {
    await startProject(project, env);
    started.add(project);
  }

  const post = async (origin, url, body) => {
    const response = await fetch(new URL(url, origin), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-drawing': '1' },
      body: body && JSON.stringify(body),
    });
    assert.ok(response.ok, `${url}: HTTP ${response.status}`);
    return response.json();
  };
  await post(peer, '/api/providers/claude/login');
  await post(base, '/api/providers/claude/login');
  const make = async (origin, role, parent) => (await post(origin, '/api/sessions', {
    items: [{ role, model: 'claude-sonnet-5-5', task: 'fixture' }], parent, worktree: false,
  })).sessions[0];
  const lead = await make(peer, 'lead');
  const member = await make(peer, 'impl', lead.id);
  const finished = await make(peer, 'impl', lead.id);
  await until(async () => {
    const { sessions } = await (await fetch(new URL('/api/state', peer))).json();
    return sessions.length === 3 && sessions.every((session) => session.status === 'idle');
  });
  await post(peer, `/api/sessions/${finished.id}/kill`);

  forged = createServer((req, res) => {
    forgedRequests++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ projects: [
      { name: 'forged', path: forgedRoot, port: forged.address().port, current: true },
    ] }));
  });
  await listen(forged);
  await mkdir(join(forgedRoot, '.dispatch'), { recursive: true });
  await writeFile(join(forgedRoot, '.dispatch', 'server.port'), String(forged.address().port));

  legacy = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ projects: [{ name: 'legacy', path: legacyRoot, port: legacy.address().port, current: true }] }));
  });
  const legacyPort = await listen(legacy);
  const legacyState = join(legacyRoot, '.dispatch');
  await mkdir(join(legacyState, '.drawing'), { recursive: true });
  await writeFile(join(legacyState, 'server.port'), String(legacyPort));
  await writeFile(join(legacyState, 'server.pid'), String(process.pid));
  await writeFile(join(legacyState, '.drawing', 'server.lock'), JSON.stringify({ pid: process.pid, port: legacyPort }));

  const get = async (origin, url) => {
    const response = await fetch(new URL(url, origin), { redirect: 'error' });
    assert.ok(response.ok, `${url}: HTTP ${response.status}`);
    return response.json();
  };
  const identities = (await get(base, '/api/service-projects')).projects;
  const source = identities.find(project => project.current)?.identity;
  const target = identities.find(project => project.port === Number(new URL(peer).port))?.identity;
  assert.ok(source && target);
  assert.equal(identities.find(project => project.port === legacyPort)?.identity, undefined);

  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  page.setDefaultTimeout(7_000);
  const scratchOrigins = new Set([new URL(base).origin, new URL(peer).origin]);
  const browserRequests = [];
  page.on('request', request => browserRequests.push(request));
  await page.route('**/*', (route) => scratchOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  await page.clock.install();
  await page.context().addCookies([{ name: 'fixture_cookie', value: 'shell-only', url: base }]);
  await page.goto(`${base}#board`);

  const sidebar = page.getByLabel('사이드바', { exact: true });
  const projects = sidebar.getByRole('navigation', { name: '프로젝트', exact: true });
  const project = (name) => projects.getByRole('button', { name, exact: true });
  const current = projects.locator('[aria-current="location"]');
  const count = (name) => project(name).locator('[data-slot="sidebar-menu-badge"]');
  const waitCount = (name, value) => count(name).filter({ hasText: new RegExp(`^${value}$`) }).waitFor();
  const dispatch = project('Dispatch');
  const peerRow = project('Sim Client');
  await waitCount('Sim Client', 2);
  assert.equal(await dispatch.getAttribute('aria-current'), 'location');
  assert.equal(await current.count(), 1);
  assert.equal(await projects.getByRole('button').count(), 5);
  assert.equal(await projects.getByText('5', { exact: true }).count(), 1);
  for (const name of ['Dispatch', 'Keeper2 Bridge', 'Sim Studio']) await waitCount(name, 0);
  assert.equal(forgedRequests, 0);

  const styles = [];
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.locator(`html[data-theme="${theme}"]`).waitFor();
    await page.clock.runFor(250);
    const active = await dispatch.evaluate((link) => {
      const row = getComputedStyle(link);
      const bar = getComputedStyle(link, '::before');
      return { background: row.backgroundColor, weight: row.fontWeight, bar: bar.borderInlineStartWidth, barColor: bar.borderInlineStartColor };
    });
    assert.equal(active.weight, '600');
    assert.equal(active.bar, '2px');
    assert.notEqual(active.background, 'rgba(0, 0, 0, 0)');
    assert.notEqual(await count('Dispatch').evaluate((n) => getComputedStyle(n).color),
      await count('Sim Client').evaluate((n) => getComputedStyle(n).color));
    styles.push(active);
    if (process.env.DRAW_SHOTS) await sidebar.screenshot({ path: join(process.env.DRAW_SHOTS, `${theme}.png`) });
  }
  assert.notEqual(styles[0].background, styles[1].background);
  assert.notEqual(styles[0].barColor, styles[1].barColor);

  await post(peer, `/api/sessions/${member.id}/kill`);
  await page.clock.fastForward(16_000);
  await waitCount('Sim Client', 1);
  const shellSession = await make(base, 'lead');
  await waitCount('Dispatch', 1);

  const scroller = sidebar.locator('[data-slot="sidebar-content"]');
  await scroller.evaluate((node) => { node.style.maxHeight = '160px'; });
  await peerRow.focus();
  const scroll = await scroller.evaluate(node => node.scrollTop);
  assert.ok(scroll > 0);
  const address = page.url();
  const originalSidebar = await sidebar.elementHandle();
  const originalPeer = await peerRow.elementHandle();
  const expectShell = async () => {
    assert.equal(page.url(), address);
    assert.ok(await sidebar.evaluate((node, previous) => node === previous, originalSidebar));
  };
  const menu = page.getByRole('button', { name: '더 보기', exact: true });
  const confirm = page.locator('[data-app-dialog]');
  const askToClear = async () => {
    await menu.click();
    await page.getByRole('menuitem', { name: '모든 세션 정리', exact: true }).click();
    await confirm.waitFor();
  };
  const apiRequest = (endpoint, origin, method = 'GET') => page.waitForRequest((request) =>
    request.method() === method && request.url() === new URL(endpoint, origin).href);
  const apiResponse = (endpoint, origin) => page.waitForResponse(response =>
    response.request().method() === 'GET' && response.url() === new URL(endpoint, origin).href);
  const active = row => until(async () => await row.getAttribute('aria-current') === 'location');

  // Keep the protected GET pending while a confirmation still belongs to the shell board.
  let releaseProbe;
  const probeGate = new Promise(resolve => { releaseProbe = resolve; });
  let releaseState, stateAttempted;
  const stateGate = new Promise(resolve => { releaseState = resolve; });
  const stateFinished = new Promise(resolve => { stateAttempted = resolve; });
  const oldSnapshot = await get(peer, '/api/state');
  let stateRequests = 0;
  await page.route(new URL('/api/state', peer).href, async route => {
    stateRequests++;
    if (stateRequests === 1) {
      await probeGate;
      await route.continue();
    } else if (stateRequests === 2) {
      await stateGate;
      try {
        await route.fulfill({ json: oldSnapshot, headers: { 'access-control-allow-origin': new URL(base).origin } });
      } catch {
        // An already aborted fetch may no longer have a browser interception to fulfill.
      } finally {
        stateAttempted();
      }
    } else {
      await route.continue();
    }
  });
  const protectedRead = apiRequest('/api/state', peer);
  const peerStream = apiResponse('/api/events', peer);
  await page.keyboard.press('Enter');
  assert.equal(await (await protectedRead).headerValue('cookie'), null);
  await askToClear();
  assert.equal(await dispatch.getAttribute('aria-current'), 'location');
  assert.equal(browserRequests.filter(request => request.method() === 'POST' && request.url().endsWith('/api/sessions/clear')).length, 0);
  releaseProbe();
  const stream = await peerStream;
  assert.equal(stream.status(), 200);
  assert.equal(await stream.headerValue('access-control-allow-origin'), new URL(base).origin);
  assert.equal(await stream.headerValue('access-control-allow-credentials'), null);
  assert.equal(await stream.request().headerValue('origin'), new URL(base).origin);
  assert.equal(await stream.request().headerValue('x-dispatch'), '1');
  assert.equal(await stream.request().headerValue('x-dispatch-version'), target.version);
  assert.equal(await stream.request().headerValue('x-dispatch-protocol'), String(target.protocol));
  assert.equal(await stream.request().headerValue('x-dispatch-instance'), target.instanceId);
  assert.equal(await stream.request().headerValue('x-dispatch-source-instance'), source.instanceId);
  assert.equal(await stream.request().headerValue('x-drawing'), null);
  assert.equal(await stream.request().headerValue('cookie'), null);
  await until(() => stateRequests >= 2);
  await active(peerRow);
  await confirm.waitFor({ state: 'detached' });
  await expectShell();
  assert.equal(await scroller.evaluate(node => node.scrollTop), scroll);

  await waitCount('Sim Client', 1);
  const settings = sidebar.getByTestId('settings-trigger');
  await settings.click();
  const settingsDialog = page.getByRole('dialog', { name: '설정', exact: true });
  await settingsDialog.waitFor();
  assert.equal(await settingsDialog.getByRole('link', { name: '기존 주소에서 설정 열기' }).getAttribute('href'), `${peer}#board=settings`);
  await page.keyboard.press('Escape');
  await settingsDialog.waitFor({ state: 'hidden' });
  await post(base, '/api/user-defaults', { theme: 'light' });
  await page.locator('html[data-theme="light"]').waitFor();
  const more = await make(peer, 'impl', lead.id);
  await waitCount('Sim Client', 2);
  await askToClear();
  const write = apiRequest('/api/sessions/clear', peer, 'POST');
  await confirm.getByRole('button', { name: '모두 정리' }).click();
  assert.equal(await (await write).headerValue('x-dispatch-instance'), target.instanceId);
  await waitCount('Sim Client', 0);
  assert.ok((await get(base, '/api/state')).sessions.some(session => session.id === shellSession.id));
  assert.ok(!(await get(peer, '/api/state')).sessions.some(session => session.id === more.id));
  assert.deepEqual(browserRequests.filter(request => request.method() === 'POST' && request.url().endsWith('/api/sessions/clear'))
    .map(request => new URL(request.url()).origin), [new URL(peer).origin]);

  await page.clock.fastForward(16_000);
  assert.ok(await peerRow.evaluate((node, previous) => node === previous, originalPeer));
  const cancelledStream = page.waitForEvent('requestfailed', request => request === stream.request());
  const shellState = apiRequest('/api/state', base);
  await dispatch.click();
  await shellState;
  await cancelledStream;
  await active(dispatch);
  releaseState();
  await stateFinished;
  await expectShell();
  const late = await make(peer, 'lead');
  await waitCount('Dispatch', 1);
  await page.clock.fastForward(16_000);
  await waitCount('Sim Client', 1);
  assert.equal(await dispatch.getAttribute('aria-current'), 'location');
  assert.equal(browserRequests.filter(request => request.method() === 'GET' && request.url() === new URL('/api/events', base).href).length, 1);
  await post(base, `/api/sessions/${shellSession.id}/kill`);
  await waitCount('Dispatch', 0);
  assert.ok((await get(peer, '/api/state')).sessions.some(session => session.id === late.id));

  const fallback = () => projects.getByRole('link', { name: '기존 주소에서 열기' });
  await project('legacy').click();
  await projects.getByText('버전이 달라 열 수 없어요', { exact: false }).waitFor();
  assert.equal(await fallback().getAttribute('href'), `http://127.0.0.1:${legacyPort}/#board`);
  assert.equal(browserRequests.some(request => new URL(request.url()).port === String(legacyPort)), false);
  await expectShell();

  // Project selection keeps the mobile sheet open, with the same scroller and scroll offset.
  const mobile = await browser.newPage({ viewport: { width: 390, height: 640 }, reducedMotion: 'reduce' });
  await mobile.route('**/*', route => scratchOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  await mobile.goto(address);
  await mobile.getByRole('button', { name: '메뉴 열기' }).click();
  const sheet = mobile.getByRole('navigation', { name: '사이드바', exact: true });
  const mobilePeer = sheet.getByRole('button', { name: 'Sim Client', exact: true });
  await mobilePeer.focus();
  const mobileSidebar = await sheet.elementHandle();
  const mobileScroll = sheet.locator('[data-slot="sidebar-content"]');
  const beforeScroll = await mobileScroll.evaluate(node => node.scrollTop);
  await mobile.keyboard.press('Enter');
  await active(mobilePeer);
  assert.equal(mobile.url(), address);
  assert.ok(await sheet.evaluate((node, previous) => node === previous, mobileSidebar));
  assert.equal(await mobileScroll.evaluate(node => node.scrollTop), beforeScroll);
  await mobile.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  await mobile.close();

  // A different service on a previously listed port cannot pass the protected state read.
  const peerPort = Number(new URL(peer).port);
  stop(peerRoot);
  started.delete(peerRoot);
  const replacementRequests = [];
  replacement = createServer((req, res) => { replacementRequests.push(req.method); res.writeHead(403).end(); });
  await until(async () => {
    try {
      await listen(replacement, peerPort);
      return true;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      return false;
    }
  });
  await peerRow.click();
  await projects.getByText('프로젝트 연결을 확인하지 못했어요.', { exact: false }).waitFor();
  assert.equal(await fallback().getAttribute('href'), `${peer}#board`);
  assert.ok(replacementRequests.length > 0);
  assert.ok(replacementRequests.every(method => method === 'OPTIONS' || method === 'GET'));
  await active(dispatch);
  await expectShell();
  await page.clock.fastForward(16_000);
  await peerRow.waitFor({ state: 'detached' });
});
