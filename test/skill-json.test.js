import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pluginTree, runScript, stubServer } from './helpers/dispatch-team.mjs';

const skills = new URL('../plugin/skills/', import.meta.url).pathname;
const teamScript = (script) => join(skills, 'dispatch-team/scripts', script);
const statusScript = join(skills, 'dispatch-status/scripts/status.sh');
const tasks = Array.from({ length: 2000 }, (_, i) => ({
  id: `card-${i}`, title: `Card ${i}`, stage: 'done', note: 'x'.repeat(160),
}));

const scripts = [
  { name: 'team', file: (tree) => join(tree.scripts, 'team.sh'), args: (dir) => [dir, 'small', 'Issue #165'], output: /^S1\s+default-lead/m },
  { name: 'add', file: () => teamScript('add.sh'), args: () => ['L', 'impl', 'Issue #165'], output: /^S1\s+default-impl/m },
  { name: 'relay', file: (tree) => join(tree.scripts, 'relay.sh'), args: (dir) => [dir, 'L', 'small', 'Issue #165'], output: /^S1\s+default-lead/m },
  { name: 'status', file: () => statusScript, args: () => [], output: /^작업 0개/m },
  { name: 'auto-all', file: () => teamScript('auto-all.sh'), args: () => [], output: /^Lead: plan → auto$/m },
];

async function withScript(script, { rules, ...options }, check) {
  const stub = await stubServer({
    sessions: [{ id: 'L', name: 'Lead', role: 'lead', canSpawn: true, status: 'idle', perm: 'plan' }],
    ...options,
  });
  const tree = pluginTree();
  try {
    if (rules) writeFileSync(join(tree.scripts, '../reference/rules.md'), rules);
    const result = await runScript(script.file(tree), script.args(tree.dir), { DISPATCH_PORT: String(stub.port) });
    check(result, stub);
  } finally {
    stub.close();
    tree.cleanup();
  }
}

const [team, add, , status, autoAll] = scripts;

test('team.sh streams session creation requests larger than the argument limit', async () => {
  const rules = 'x'.repeat(320 * 1024);
  await withScript(team, { rules }, (result, stub) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(stub.posts.length, 2);
    assert.ok(stub.posts.every((body) => body.commonPrompt.startsWith(rules)));
  });
});

test('add.sh streams a large session creation response without changing its output', async () => {
  const body = JSON.stringify({ sessions: [{ name: 'Created', model: 'default-impl', branch: 'dispatch/impl-2', padding: 'x'.repeat(320 * 1024) }] });
  await withScript(add, { responses: { 'POST /api/sessions': { body } } }, (result) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'Created\tdefault-impl\tdispatch/impl-2\n');
  });
});

test('status.sh identifies a failed tasks request and still renders the board', async () => {
  const responses = { 'GET /api/tasks': { status: 503, body: 'private fixture' } };
  await withScript(status, { responses }, (result) => {
    assert.equal(result.status, 0);
    assert.equal(result.stderr, 'GET /api/tasks: curl failed (exit 22).\n');
    assert.match(result.stdout, /^작업 0개/m);
  });
});

test('status.sh identifies malformed tasks separately from malformed state', async () => {
  const responses = { 'GET /api/tasks': { body: 'private fixture: invalid JSON' } };
  await withScript(status, { responses }, (result) => {
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'Read the Dispatch board: invalid JSON from GET /api/tasks.\n');
  });
});

test('auto-all.sh reports a refused permission change without printing the response', async () => {
  const responses = { 'POST /api/sessions/L/perm': { status: 400, body: '{"error":"private fixture"}' } };
  await withScript(autoAll, { responses }, (result, stub) => {
    assert.equal(result.status, 0);
    assert.equal(result.stderr, 'Change permissions (POST /api/sessions/:id/perm): server did not confirm the change (HTTP 400).\n');
    assert.equal(stub.sessions[0].perm, 'plan');
  });
});

for (const script of [add, autoAll]) {
  for (const [error, reason] of [
    ['알 수 없는 역할: private fixture', 'unknown role'],
    ['이 모델에서 쓸 수 없는 생각 수준이에요', 'unsupported effort'],
  ]) {
    test(`${script.name}.sh reports HTTP 400 as ${reason} without printing the response`, async () => {
      const endpoint = script === add ? 'POST /api/sessions' : 'POST /api/sessions/L/perm';
      const body = JSON.stringify({ error, details: 'private fixture', ok: true });
      await withScript(script, { responses: { [endpoint]: { status: 400, body } } }, (result) => {
        assert.equal(result.status, script === add ? 1 : 0);
        assert.equal(result.stdout, '');
        assert.deepEqual(result.stderr.match(/: ([^:\n]+) \(HTTP 400\)\.\n$/)?.slice(1), [reason]);
        assert.doesNotMatch(result.stderr, /private fixture|Lead/);
      });
    });
  }
}

for (const script of scripts) {
  test(`${script.name}.sh handles 2,000 cards and JSON over 300 KiB`, async () => {
    assert.ok(Buffer.byteLength(JSON.stringify({ tasks })) > 300 * 1024);
    await withScript(script, { tasks }, (result) => {
      assert.equal(result.status, 0, result.stderr);
      if (script === team || script.name === 'relay') {
        assert.match(result.stderr, /^Dispatch: http:\/\/127\.0\.0\.1:\d+\n$/);
      } else {
        assert.equal(result.stderr, '');
      }
      assert.match(result.stdout, script.output);
    });
  });

  test(`${script.name}.sh diagnoses malformed state without leaking it`, async () => {
    const responses = { 'GET /api/state': { body: 'private fixture: invalid JSON' } };
    await withScript(script, { responses }, (result, stub) => {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^[^\n]+: invalid JSON from GET \/api\/state\.\n$/);
      assert.doesNotMatch(result.stderr, /private fixture/);
      assert.equal(stub.posts.length, 0);
      assert.equal(stub.sessions.length, 1);
    });
  });
}
