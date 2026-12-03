import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { AGENT_CLIS, FAKE_MARKER, which } from '../../server/dispatch/cli.js';
import { fakeCliBin, until } from '../fixtures/fake-cli/index.mjs';

const enabled = process.env.DRAW_E2E === '1' && process.env.CHROME && process.env.PLAYWRIGHT_CORE;

test('the sidebar preserves its state during same-server navigation', {
  skip: !enabled && 'set DRAW_E2E=1, CHROME and PLAYWRIGHT_CORE to run',
  timeout: 60_000,
}, async (t) => {
  const { chromium } = await import(pathToFileURL(join(process.env.PLAYWRIGHT_CORE, 'index.mjs')).href);
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  assert.ok(port > 0 && ![4330, 4000, 36693].includes(port));

  const dir = mkdtempSync(join(tmpdir(), 'dispatch-sidebar-nav-'));
  const repo = join(dir, 'repo');
  const home = join(dir, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  const fake = fakeCliBin();
  let server, exited, browser;
  t.after(async () => {
    await browser?.close();
    server?.kill();
    await exited;
    fake.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const env = {
    ...fake.env,
    HOME: home,
    PATH: `${fake.dir}:${dirname(which('git'))}`,
    DISPATCH_PORT: String(port),
    DRAWING_USER_DEFAULTS: 'off',
    DRAW_WORKSPACE_WATCH: 'poll',
    GIT_CONFIG_NOSYSTEM: '1',
    NODE_TEST_CONTEXT: 'child',
  };
  assert.ok(existsSync(join(fake.dir, FAKE_MARKER)));
  for (const cli of AGENT_CLIS) assert.equal(which(cli, env.PATH), join(fake.dir, cli));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env });
  git('init', '-q', '-b', 'develop');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'scratch commit', '--allow-empty');

  const base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server/index.js', repo], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = once(server, 'exit');
  let log = '';
  server.stdout.on('data', (data) => { log += data; });
  await until(() => log.includes(`${base}/`) && log.includes(`workspace ${repo}`), 10_000);
  // Register only the scratch server. The browser adds fixture rows to overflow the sidebar.
  mkdirSync(join(repo, '.dispatch', '.drawing'), { recursive: true });
  writeFileSync(join(repo, '.dispatch', 'server.port'), String(port));
  writeFileSync(join(repo, '.dispatch', 'server.pid'), String(server.pid));
  writeFileSync(join(repo, '.dispatch', '.drawing', 'server.lock'), JSON.stringify({ pid: server.pid, port }));

  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME });
  async function open(viewport, path) {
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
    await page.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await page.route('**/api/service-projects', async (route) => {
      const response = await route.fetch();
      const { projects } = await response.json();
      await route.fulfill({ json: { projects: [...projects, ...Array.from({ length: 24 }, (_, i) => ({
        name: `Fixture ${i + 1}`, port: i + 1, current: false, sessionCount: 0,
      }))] } });
    });
    await page.goto(`${base}${path}`);
    return page;
  }

  const sidebarFor = (page) => page.getByRole('navigation', { name: '사이드바', exact: true });
  const scrollerFor = (sidebar) => sidebar.locator('[data-slot="sidebar-content"]');
  const row = (sidebar, id) => sidebar.locator(`[data-nav="${id}"]`);
  const currentProject = (sidebar) => sidebar.getByRole('link', { name: 'repo', exact: true });
  const heading = (page, name) => page.locator('[data-session-board]').getByRole('heading', { name, exact: true });
  const scrollTop = (scroller) => scroller.evaluate((node) => node.scrollTop);
  async function scroll(scroller, top) {
    await scroller.evaluate((node, offset) => { node.scrollTop = offset; }, top);
    assert.equal(await scrollTop(scroller), top);
  }

  await t.test('desktop tabs, timeline, history and settings preserve the same desktop sidebar', async () => {
    const page = await open({ width: 1280, height: 640 }, '/#board');
    const sidebar = sidebarFor(page);
    await currentProject(sidebar).waitFor();
    const scroller = scrollerFor(sidebar);
    const original = await sidebar.elementHandle();
    const width = sidebar.getByRole('separator', { name: '사이드바 너비' });
    const initialWidth = await width.getAttribute('aria-valuenow');
    await width.press('ArrowRight');
    const resized = await width.getAttribute('aria-valuenow');
    assert.notEqual(resized, initialWidth);

    // Keep all three navigation rows visible so keyboard focus itself does not scroll the sidebar.
    await scroll(scroller, 10);
    async function check(active) {
      assert.ok(await sidebar.evaluate((node, saved) => node === saved, original));
      assert.equal(await scrollTop(scroller), 10);
      assert.equal(await row(sidebar, active).getAttribute('aria-current'), 'page');
      assert.equal(await currentProject(sidebar).getAttribute('aria-current'), 'location');
      assert.equal(await width.getAttribute('aria-valuenow'), resized);
    }

    const branches = row(sidebar, 'branches');
    await branches.press('Enter');
    await heading(page, '브랜치').waitFor();
    assert.ok(await branches.evaluate((node) => node === document.activeElement));
    await check('branches');
    await row(sidebar, 'usage').click();
    await heading(page, '사용량').waitFor();
    await check('usage');
    await page.goBack();
    await heading(page, '브랜치').waitFor();
    await check('branches');
    await page.goForward();
    await heading(page, '사용량').waitFor();
    await check('usage');
    await page.evaluate(() => { location.hash = '#board=timeline'; });
    await heading(page, '타임라인').waitFor();
    await check('board');
    const settings = sidebar.getByTestId('settings-trigger');
    await settings.press('Enter');
    const dialog = page.getByRole('dialog', { name: '설정', exact: true });
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await until(() => settings.evaluate((node) => node === document.activeElement));
    await check('board');
    await page.close();
  });

  await t.test('the current project link keeps the document and query when returning to the board', async () => {
    const page = await open({ width: 1280, height: 640 }, '/?fixture=1#board=branches');
    const sidebar = sidebarFor(page);
    const project = currentProject(sidebar);
    await project.waitFor();
    await heading(page, '브랜치').waitFor();
    const scroller = scrollerFor(sidebar);
    await scroll(scroller, 60);
    const original = await sidebar.elementHandle();
    await sidebar.evaluate((node) => { window.sidebarBeforeNavigation = node; });
    await project.press('Enter');
    await heading(page, '세션 보드').waitFor();
    assert.ok(await sidebar.evaluate((node) => node === window.sidebarBeforeNavigation), 'the sidebar stays in the same document');
    assert.equal(new URL(page.url()).search, '?fixture=1');
    assert.ok(await sidebar.evaluate((node, saved) => node === saved, original));
    assert.equal(await scrollTop(scroller), 60);
    await page.goBack();
    await heading(page, '브랜치').waitFor();
    await page.goForward();
    await heading(page, '세션 보드').waitFor();
    assert.ok(await sidebar.evaluate((node, saved) => node === saved, original));
    await page.close();
  });

  await t.test('the mobile drawer closes on navigation and restores its scroll on reopen', async () => {
    const page = await open({ width: 390, height: 640 }, '/#board');
    const menu = page.getByRole('button', { name: '메뉴 열기' });
    await menu.press('Enter');
    const sidebar = sidebarFor(page);
    await currentProject(sidebar).waitFor();
    const scroller = scrollerFor(sidebar);
    await scroll(scroller, 40);
    await row(sidebar, 'usage').press('Enter');
    await sidebar.waitFor({ state: 'hidden' });
    await heading(page, '사용량').waitFor();
    await menu.press('Enter');
    await sidebar.waitFor();
    assert.equal(await row(sidebar, 'usage').getAttribute('aria-current'), 'page');
    assert.equal(await currentProject(sidebar).getAttribute('aria-current'), 'location');
    assert.equal(await scrollTop(scroller), 40);
    await page.keyboard.press('Escape');
    await sidebar.waitFor({ state: 'hidden' });
    await page.close();
  });
});
