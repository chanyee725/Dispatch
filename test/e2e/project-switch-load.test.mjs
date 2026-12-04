// Run after npm run build with DRAW_E2E=1, CHROME and PLAYWRIGHT_CORE.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const enabled = process.env.DRAW_E2E === '1' && process.env.CHROME && process.env.PLAYWRIGHT_CORE;

test('project selection paints the target list with one state read and keeps live updates', { skip: !enabled, timeout: 30_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'dispatch-switch-load-'));
  const fixture = fork(new URL('../fixtures/project-switch/servers.mjs', import.meta.url), [scratch], {
    env: { HOME: scratch, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', NODE_TEST_CONTEXT: 'child' },
  });
  const exited = once(fixture, 'exit');
  let browser;
  t.after(async () => {
    await browser?.close();
    if (fixture.connected) fixture.send('stop');
    await exited;
    await rm(scratch, { recursive: true, force: true });
  });
  const [shell, target, other] = await Promise.race([
    once(fixture, 'message').then(([urls]) => urls),
    exited.then(([code]) => { throw new Error('Project fixtures exited: ' + code); }),
  ]);
  const { chromium } = await import(pathToFileURL(join(process.env.PLAYWRIGHT_CORE, 'index.mjs')).href);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const allowed = new Set([shell, target, other]);
  await page.route('**/*', route => allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const network = await page.context().newCDPSession(page);
  await network.send('Network.enable');
  const requests = new Map();
  network.on('Network.requestWillBeSent', event => requests.set(event.requestId, {
    url: new URL(event.request.url), method: event.request.method, start: event.timestamp, wallTime: event.wallTime * 1000, type: event.type, chunks: [],
  }));
  network.on('Network.dataReceived', event => {
    const request = requests.get(event.requestId);
    if (request) request.chunks.push({ wallTime: request.wallTime + (event.timestamp - request.start) * 1000, bytes: event.dataLength });
  });
  network.on('Network.loadingFinished', event => {
    const request = requests.get(event.requestId);
    if (request) request.end = event.timestamp;
  });
  const pick = name => page.getByRole('button', { name: 'fixture-' + name, exact: true }).click();
  const row = id => page.locator('[data-agent-live="' + id + '"]');

  await page.goto(shell + '/#board');
  await row('shell-0').waitFor();
  await page.getByRole('button', { name: 'fixture-target', exact: true }).waitFor();
  await page.evaluate(() => {
    window.fixtureDocument = true;
    document.addEventListener('click', () => {
      const started = performance.now();
      window.fixturePaint = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          if (!document.querySelector('[data-agent-live="target-0"]')) return;
          observer.disconnect();
          requestAnimationFrame(() => resolve({
            listMs: Math.round(performance.now() - started),
            visibleAt: performance.timeOrigin + performance.now(),
          }));
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
    }, { capture: true, once: true });
  });
  requests.clear();
  await pick('target');
  await row('target-0').waitFor();
  const { listMs, visibleAt } = await page.evaluate(() => window.fixturePaint);
  assert.equal(await page.locator('[data-agent-live^="target-"]').count(), 15);
  const beforeList = [...requests.values()].filter(request => allowed.has(request.url.origin) && request.wallTime <= visibleAt);
  const first = Math.min(...beforeList.map(request => request.start));
  t.diagnostic(JSON.stringify({ listMs, requests: beforeList.map(({ url, type, method, start, end, chunks }) => ({
    service: url.origin === target ? 'target' : url.origin === shell ? 'shell' : 'other',
    path: url.pathname, type, method, startMs: Math.round((start - first) * 1000),
    ...(end && { endMs: Math.round((end - first) * 1000) }), bytes: chunks.reduce((total, chunk) => total + (chunk.wallTime <= visibleAt ? chunk.bytes : 0), 0),
  })) }));
  assert.equal(await page.evaluate(() => window.fixtureDocument), true);
  assert.equal(new URL(page.url()).origin, shell);
  assert.equal(await row('shell-0').count(), 0);
  assert.equal(beforeList.filter(request => request.url.pathname === '/api/state' && request.method === 'GET').length, 1);
  assert.equal(beforeList.filter(request => /\/messages$|^\/api\/(usage|branches|limits)/.test(request.url.pathname)).length, 0);
  assert.equal(beforeList.filter(request => ['Document', 'Script'].includes(request.type)).length, 0);

  await pick('other');
  await row('other-0').waitFor();
  assert.equal(await row('target-0').count(), 0);
  const eventsUrl = target + '/api/events';
  let allowStream;
  const heldStream = new Promise(resolve => { allowStream = resolve; });
  await page.route(eventsUrl, async route => {
    await heldStream;
    await route.continue();
  });
  try {
    await pick('target');
    await row('target-0').waitFor();
    assert.equal(await row('other-0').count(), 0);
    const resumed = page.waitForResponse(response => response.url() === eventsUrl && response.ok());
    allowStream();
    await resumed;
  } finally {
    allowStream();
    await page.unroute(eventsUrl);
  }
  fixture.send('session');
  await row('target-live').waitFor();
  const reconnected = page.waitForResponse(response => response.url() === eventsUrl && response.ok());
  fixture.send('disconnect');
  await reconnected;
  await row('target-live').waitFor();

  await row('target-0').click();
  const transcript = page.waitForResponse(response => response.url() === target + '/api/sessions/target-0/messages');
  await page.locator('dialog.agent-live').getByRole('tab', { name: '대화', exact: true }).click();
  const history = await transcript;
  assert.equal(history.ok(), true);
  const historyBytes = (await history.body()).byteLength;
  assert.ok(historyBytes > 1_000_000);
  t.diagnostic('on-demand transcript bytes: ' + historyBytes);
  await page.keyboard.press('Escape');
  await pick('shell');
  await row('shell-0').waitFor();
  assert.equal(await row('target-live').count(), 0);
});
