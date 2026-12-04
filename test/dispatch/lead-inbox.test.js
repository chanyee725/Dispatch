import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PassThrough, Readable } from "node:stream";
import { diskView } from "../../server/dispatch/dispatch-store.js";
import { Hub } from "../../server/dispatch/hub.js";
import { onJsonLines } from "../../server/dispatch/hub-util.js";
import { adapt, routeTable } from "../../server/dispatch/routes.js";
import { patchTeam } from "../../server/dispatch/settings.js";
import { fakeCliBin, fakeSpawner, until } from "../fixtures/fake-cli/index.mjs";

function fixture({ provider = "claude", limit = 4 } = {}) {
  const store = { data: { seq: 0, sessions: {}, tasks: {}, settings: { guard: { enabled: false }, team: { maxLeadInbox: limit, rotateLead: 0 } } }, save() {} };
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const models = [{ id: "fake", provider, contextWindow: 100_000 }];
  const hub = new Hub({ root: "/tmp", store, models, roles: [], port: 0, limits: Object.assign(new EventEmitter(), { claude: {} }) });
  hub.refreshCodex = async () => {};
  hub.boardNote = () => "";
  const add = (id, parent = null) => (store.data.sessions[id] = {
    id, parent, folder: null, name: id, roleName: parent ? "팀원" : "관리자", canSpawn: !parent, perm: "auto", provider, model: "fake",
    turns: 0, status: parent ? "idle" : "running", usage: { ...usage }, startedAt: Date.now(),
  });
  const lead = add("lead");
  const a = add("a", lead.id), b = add("b", lead.id);
  const work = [];
  const attach = (lead) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: { write: (line, callback) => { const { message } = JSON.parse(line); if (message) work.push(message.content); callback?.(); } },
      stdout: new PassThrough(), stderr: new EventEmitter(), kill() {},
    });
    hub.attach(lead, proc, provider === "claude" ? "exit" : "close");
    return proc;
  };
  const proc = attach(lead);
  hub.start = (s, text, _images, onStart) => {
    work.push(text);
    attach(s);
    hub.touch(s, { status: "running" });
    onStart?.(true);
  };
  const report = (s, text) => { hub.rt(s.id).lastText = text; hub.reportToParent(s); };
  const done = (s = lead) => hub.onClaude(s, { type: "result" });
  const inboxCount = (s = lead) => hub.publicSession(s).leadInboxCount;
  const messages = () => work.map(text => text.split("\n")[1]);
  return { hub, store, lead, a, b, work, report, done, proc, inboxCount, add, attach, messages };
}

function messagePost(hub, pathname) {
  const entry = routeTable({ hub, root: "/tmp", store: {}, models: [] })
    .find(([method, path]) => method === "POST" && path.test(pathname));
  const route = adapt(entry);
  return async (body) => {
    const req = Readable.from([JSON.stringify(body)]);
    const result = {};
    const res = {
      writeHead: (status) => { result.status = status; },
      end: (text) => { result.body = JSON.parse(text); },
    };
    await route.handler(req, res, null, route.path.exec(pathname));
    return result;
  };
}

test("batch prioritizes operator FIFO over reports while the lead is working", () => {
  const { hub, lead, a, b, work, report, done, inboxCount } = fixture();
  report(a, "earliest report");
  hub.messageSession(lead.id, "first instruction");
  report(b, "later report");
  hub.messageSession(lead.id, "second instruction");
  assert.equal(hub.publicSession(lead).state, "working");
  assert.equal(work.length, 0);
  done();
  assert.deepEqual(work, [
    "first instruction\n\nsecond instruction\n\n[a(팀원) 보고]\nearliest report\n\n[b(팀원) 보고]\nlater report",
  ]);
  assert.equal(inboxCount(), 0);
});

test("batch coalesces automatic reports while retaining explicit messages, questions and receipts", () => {
  const { hub, lead, a, b, work, report, done, inboxCount } = fixture({ limit: 8 });
  hub.boardNote = () => "\n\n[작업 보드] card";
  report(a, "superseded report");
  hub.messageLead(a.id, "explicit one", "one");
  report(b, "another worker");
  hub.messageLead(b.id, "worker follow-up", "one");
  hub.queueSessionQuestion(a, lead, "which target?");
  hub.messageLead(a.id, "explicit two", "two");
  report(a, "latest report");
  done();
  assert.deepEqual(work, [
    "[a(팀원) 메시지]\nexplicit one\n\n[b(팀원) 보고]\nanother worker\n\n[b(팀원) 메시지]\nworker follow-up\n\n[a 세션 질문]\nwhich target?\n\n[a(팀원) 메시지]\nexplicit two\n\n[a(팀원) 보고]\nlatest report\n\n[작업 보드] card",
  ]);
  assert.equal(inboxCount(), 0);
  for (const key of ["one", "two"]) {
    assert.deepEqual(hub.messageLead(a.id, "ignored duplicate", key), { ok: true, delivered: true, duplicate: true });
  }
  assert.deepEqual(hub.messageLead(b.id, "ignored duplicate", "one"), { ok: true, delivered: true, duplicate: true });
  for (const sender of [a, b]) {
    assert.equal(hub.rt(sender.id).pendingReports.length, 0);
    assert.ok(hub.rt(sender.id).autoRemove);
    hub.cancelAutoRemove(sender.id);
  }
});

test("a newer automatic report preserves a question addressed to the parent lead", () => {
  const { hub, lead, a, attach, work, done, inboxCount } = fixture();
  attach(a);
  const finish = text => {
    hub.onClaude(a, { type: "assistant", message: { content: [{ type: "text", text }] } });
    done(a);
  };
  const question = "@lead: 어느 후보를 검증할까요?";
  hub.send(a.id, "Check the candidate");
  finish(question);
  assert.equal(a.questionRecipient?.id, lead.id);
  hub.send(a.id, "Continue checking");
  finish("Latest progress");
  assert.equal(inboxCount(), 2);

  done(lead);
  assert.equal(work.at(-1), `[a(팀원) 보고]\n${question}\n\n[a(팀원) 보고]\nLatest progress`);
  assert.equal(inboxCount(), 0);
  hub.cancelAutoRemove(a.id);
});

for (const state of ["busy", "idle", "waiting for a web answer"]) {
  test(`five fake CLI completions deliver reports to a lead that starts ${state}`, async t => {
    const root = mkdtempSync(join(tmpdir(), "dispatch-report-burst-"));
    const git = (...args) => execFileSync("git", ["-C", root, ...args]);
    git("init", "-qb", "develop");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    const gate = join(root, "finish-first-turn");
    const workersGate = join(root, "finish-worker-turns");
    const waiting = state === "waiting for a web answer";
    const question = "질문 1/1: 어디에서 확인할까요?\n1. 격리 환경\n2. 개발 환경";
    const bin = fakeCliBin({ scenarios: {
      claude: [
        { type: "assistant", message: { content: [{ type: "text", text: waiting ? question : "Working." }] } },
        ...(!waiting ? [{ $waitFor: gate }] : []),
        { type: "result", subtype: "success" },
      ],
      agy: [{ $waitFor: workersGate }, { event: "result", result: { status: "OK", response: "Worker finished." } }],
    } });
    const models = [
      { id: "claude-haiku-5-5", provider: "claude", contextWindow: 200_000 },
      { id: "gemini-4-hydrogen-low", provider: "gemini", contextWindow: 200_000 },
    ];
    const store = { data: { sessions: {}, tasks: {}, settings: { guard: { enabled: false }, team: { rotateLead: 0 } } }, save() {}, addDaily() {} };
    const hub = new Hub({ root, store, models, roles: [], port: 0, limits: Object.assign(new EventEmitter(), { claude: {} }), spawnCli: fakeSpawner(bin) });
    t.after(() => {
      hub.stopAll();
      bin.cleanup();
      rmSync(root, { recursive: true, force: true });
    });
    const add = (id, parent = null) => (store.data.sessions[id] = {
      id, name: id, parent, cwd: root, roleName: parent ? "팀원" : "관리자", canSpawn: !parent, perm: "auto",
      provider: models[parent ? 1 : 0].provider, model: models[parent ? 1 : 0].id,
      status: "idle", turns: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const lead = add("lead");
    const reports = () => hub.transcript(lead.id).filter(e => e.kind === "user" && e.text.includes("보고]"));
    if (state !== "idle") hub.send(lead.id, "Start the first turn");
    if (waiting) await until(() => hub.publicSession(lead).state === "waiting");

    const workers = Array.from({ length: 5 }, (_, i) => add(`worker-${i + 1}`, lead.id));
    for (const worker of workers) hub.send(worker.id, "Finish the assigned check");
    await until(() => bin.calls().filter(call => call.bin === "agy" && call.cwd === root).length === 5);
    writeFileSync(workersGate, "");
    await until(() => workers.every(worker => worker.turns === 1 && !hub.rt(worker.id).proc));
    if (state !== "idle") {
      assert.equal(reports().length, 0);
      assert.equal(hub.leadInboxSize(lead), 5);
    }
    if (waiting) hub.messageSession(lead.id, "격리 환경", { messageId: "fixture-answer" });
    else writeFileSync(gate, "");

    const totalTurns = waiting ? 3 : state === "idle" ? 1 : 2;
    await until(() => lead.status === "idle" && lead.turns > 0 && !hub.leadInboxSize(lead));
    const sizes = reports().map(({ text }) => (text.match(/Worker finished\./g) ?? []).length);
    t.diagnostic(`report turns: ${sizes.length}, reports per turn: ${sizes.join("+")}, total completed lead turns: ${lead.turns}`);
    assert.equal(sizes.length, 1);
    assert.deepEqual(sizes, [5]);
    assert.equal(lead.turns, totalTurns);
    assert.deepEqual(reports().flatMap(({ text }) => [...text.matchAll(/\[worker-(\d)\(팀원\) 보고\]/g)].map(match => Number(match[1]))).sort(), [1, 2, 3, 4, 5]);
    if (waiting) {
      const inputs = hub.transcript(lead.id).filter(e => e.kind === "user");
      assert.deepEqual(inputs.slice(0, 2).map(e => e.text), ["Start the first turn", "격리 환경"]);
      assert.equal(inputs[2], reports()[0]);
    }
  });
}

for (const scope of ["mixed", "all related", "unmatched"]) {
  test(`a report batch sends a bounded board note with 121 cards (${scope})`, async t => {
    const { hub, store, lead, a, b, add, report, work, done } = fixture();
    hub.boardNote = Hub.prototype.boardNote;
    t.after(() => { for (const sender of [a, b]) hub.cancelAutoRemove(sender.id); });
    lead.issue = 158;
    b.branch = "fix/current-candidate";
    const other = add("other-lead");
    for (let i = 0; i < 118; i++) {
      const cardLead = scope === "mixed" && i % 2 === 0 ? other : lead;
      const issue = scope === "all related" ? 158 : 300 + i;
      await hub.setTask(cardLead.id, { title: `#${issue} Background card ${i}`, stage: "impl" });
    }
    const current = await hub.setTask(lead.id, {
      title: scope === "all related" ? "#158 Current work" : "Current work",
      stage: "impl", owner: scope === "unmatched" ? undefined : a.name, eta_minutes: 12,
    });
    const candidate = await hub.setTask(lead.id, {
      title: scope === "all related" ? "#158 Current candidate" : "Current candidate",
      stage: "review", commit: scope === "unmatched" ? "fix/unrelated" : b.branch,
    });
    const issueCard = await hub.setTask(lead.id, { title: scope === "unmatched" ? "#600 Issue card" : "#158 Issue card" });
    // Direct matches outrank recently edited cards with only a matching issue.
    current.updatedAt = candidate.updatedAt = 1;
    assert.equal(Object.keys(store.data.tasks).length, 121);

    report(a, "Implementation checked.");
    report(b, "Candidate checked.");
    done();
    assert.equal(work.length, 1);
    const [body, note] = work[0].split("\n\n[작업 보드]");
    assert.match(body, /Implementation checked\.[\s\S]*Candidate checked\./);
    assert.ok(note && note.length <= 4_000);
    const rows = note.split("\n").filter(line => line.startsWith("- "));
    if (scope === "unmatched") {
      assert.equal(rows.length, 0);
      assert.match(note, /열린 작업 121장/);
    } else {
      assert.match(note, new RegExp(`id ${current.id}, impl, a, 12분 남음`));
      assert.match(note, new RegExp(`id ${candidate.id}, review`));
      const expectedRows = scope === "all related" ? 5 : 3;
      assert.equal(rows.length, expectedRows);
      assert.match(note, new RegExp(`외 ${hub.openTasks(lead.id).length - expectedRows}장`));
      if (scope === "mixed") {
        assert.match(note, new RegExp(`id ${issueCard.id}, plan`));
        assert.doesNotMatch(note, /Background card/);
      }
    }
  });
}

for (const kind of ["operator", "session question", "review", "explicit teammate message"]) {
  test(`an idle report window delivers a ${kind} immediately`, t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { hub, lead, a, b, report, done, work, inboxCount } = fixture();
    lead.status = "idle";
    b.status = "running";
    report(a, "Ordinary report");
    assert.deepEqual(work, []);
    assert.equal(inboxCount(), 1);
    if (kind === "operator") hub.messageSession(lead.id, "Priority input");
    if (kind === "session question") hub.queueSessionQuestion(b, lead, "Priority input?");
    if (kind === "review") {
      b.role = "review";
      report(b, "Priority input");
    }
    if (kind === "explicit teammate message") assert.equal(hub.messageLead(b.id, "Priority input").delivered, true);
    assert.equal(work.length, 1);
    assert.match(work[0], /Priority input/);
    assert.doesNotMatch(work[0], /Ordinary report/);
    done();
    t.mock.timers.tick(499);
    assert.equal(work.length, 1);
    t.mock.timers.tick(1);
    assert.equal(work.length, 2);
    assert.match(work[1], /Ordinary report/);
    assert.equal(inboxCount(), 0);
  });
}

test("a report received during a turn joins the next instruction inside an idle report window", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { hub, lead, a, b, report, done, work, inboxCount } = fixture();
  lead.status = "idle";
  b.status = "running";
  report(a, "Idle report");
  assert.deepEqual(work, []);

  hub.messageSession(lead.id, "First instruction");
  assert.deepEqual(work, ["First instruction"]);
  assert.equal(lead.status, "running");
  b.status = "idle";
  report(b, "Busy report");
  hub.messageSession(lead.id, "Second instruction");
  assert.equal(inboxCount(), 3);

  t.mock.timers.tick(499);
  assert.deepEqual(work, ["First instruction"]);
  done();
  assert.deepEqual(work, ["First instruction", "Second instruction\n\n[b(팀원) 보고]\nBusy report"]);
  assert.equal(inboxCount(), 1);
  done();
  assert.equal(work.length, 2);
  t.mock.timers.tick(1);
  assert.equal(work[2], "[a(팀원) 보고]\nIdle report");
  assert.equal(inboxCount(), 0);
});

test("a delivered busy report supersedes the same teammate's idle report", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { hub, lead, a, b, report, done, work, inboxCount } = fixture();
  lead.status = "idle";
  b.status = "running";
  report(a, "Idle report");
  assert.deepEqual(work, []);

  hub.messageSession(lead.id, "First instruction");
  report(a, "First busy report");
  report(a, "Latest busy report");
  hub.messageSession(lead.id, "Second instruction");
  t.mock.timers.tick(499);
  done();
  assert.deepEqual(work, ["First instruction", "Second instruction\n\n[a(팀원) 보고]\nLatest busy report"]);
  done();

  t.mock.timers.tick(1);
  assert.equal(work.length, 2);
  assert.equal(inboxCount(), 0);
});

test("superseded idle reports stay queued through batch overflow and failed delivery", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { hub, lead, a, b, report, done, work, proc, inboxCount } = fixture();
  lead.status = "idle";
  b.status = "running";
  report(a, "Idle report");
  hub.messageSession(lead.id, "First instruction");
  report(a, "Latest busy report");
  const fullInstruction = "Full instruction".padEnd(32_000, "x");
  hub.messageSession(lead.id, fullInstruction);

  done();
  assert.deepEqual(work, ["First instruction", fullInstruction]);
  assert.equal(inboxCount(), 2);

  const write = proc.stdin.write;
  proc.stdin.write = (_line, callback) => callback(new Error("broken pipe"));
  done();
  assert.equal(work.length, 2);
  assert.equal(inboxCount(), 2);

  proc.stdin.write = write;
  hub.messageSession(lead.id, "Retry instruction");
  assert.equal(work[2], "Retry instruction\n\n[a(팀원) 보고]\nLatest busy report");
  assert.equal(inboxCount(), 0);
  done();
  t.mock.timers.tick(500);
  assert.equal(work.length, 3);
});

test("an idle report window keeps its first deadline and releases a full inbox immediately", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const limit of [2, 3]) {
    const { lead, a, b, add, report, work, inboxCount } = fixture({ limit });
    lead.status = "idle";
    b.status = add("still-working", lead.id).status = "running";
    report(a, "First report");
    t.mock.timers.tick(499);
    assert.deepEqual(work, []);
    b.status = "idle";
    report(b, "Second report");
    assert.equal(work.length, limit === 2 ? 1 : 0);
    t.mock.timers.tick(1);
    assert.equal(work.length, 1);
    assert.match(work[0], /First report[\s\S]*Second report/);
    assert.equal(inboxCount(), 0);
  }
});

test("batch bounds aggregate text and leaves whole overflow entries queued", () => {
  const { hub, lead, a, work, done, inboxCount } = fixture({ limit: 20 });
  const board = "\n\n[작업 보드] ".padEnd(4_000, "b");
  hub.boardNote = () => board;
  for (let i = 0; i < 3; i++) {
    hub.messageSession(lead.id, ("instruction-" + i + "-").padEnd(12_000, "x"), { messageId: "instruction-" + i });
  }
  hub.queueLeadReport(a, "[a(팀원) 보고]\nreport body");
  done();
  assert.deepEqual(work[0].split("\n\n").map(text => [text.slice(0, 14), text.length]), [
    ["instruction-0-", 12_000], ["instruction-1-", 12_000],
  ]);
  assert.equal(inboxCount(), 2);
  assert.equal(hub.messageSession(lead.id, "ignored", { messageId: "instruction-2" }).delivered, false);
  done();
  assert.match(work[1], /^instruction-2-[x]+\n\n\[a\(팀원\) 보고\]\nreport body\n\n\[작업 보드\]/);
  assert.ok(work[1].length <= 32_000);
  assert.ok(work[1].endsWith(board));
  assert.equal(inboxCount(), 0);
});

test("batch failure preserves all queued receipts and long-run delivery effects until successful retry", () => {
  const { hub, lead, a, b, proc, done, inboxCount, work } = fixture({ limit: 8 });
  a.longRun = { told: false };
  hub.queueLeadReport(a, "[a(팀원) 보고]\nlength warning", { tellsLong: true });
  hub.messageLead(b.id, "explicit", "one");
  hub.messageSession(lead.id, "instruction", { messageId: "operator" });
  const write = proc.stdin.write;
  let complete;
  proc.stdin.write = (_line, callback) => { complete = callback; };
  done();
  complete(new Error("broken pipe"));
  assert.equal(inboxCount(), 3);
  assert.equal(a.longRun.told, false);
  assert.equal(hub.rt(a.id).autoRemove, undefined);
  assert.equal(hub.messageLead(b.id, "ignored", "one").delivered, false);
  assert.equal(hub.messageSession(lead.id, "ignored", { messageId: "operator" }).delivered, false);
  proc.stdin.write = write;
  hub.messageSession(lead.id, "resume");
  assert.deepEqual(work, ["instruction\n\nresume\n\n[a(팀원) 보고]\nlength warning\n\n[b(팀원) 메시지]\nexplicit"]);
  assert.equal(inboxCount(), 0);
  assert.equal(a.longRun.told, true);
  assert.ok(hub.rt(a.id).autoRemove);
  assert.equal(hub.messageLead(b.id, "ignored", "one").delivered, true);
  assert.equal(hub.messageSession(lead.id, "ignored", { messageId: "operator" }).delivered, true);
});

test("batch preserves image requests as independent operator turns ahead of reports", () => {
  const { hub, lead, a, report, done, inboxCount, work } = fixture();
  const images = [{ mediaType: "image/png", data: "aW1hZ2U=" }];
  report(a, "older report");
  hub.messageSession(lead.id, "before image");
  hub.messageSession(lead.id, "image description", { images, messageId: "image" });
  hub.messageSession(lead.id, "after image");
  done();
  assert.deepEqual(work, ["before image"]);
  assert.equal(inboxCount(), 3);
  done();
  assert.deepEqual(work[1], [
    { type: "image", source: { type: "base64", media_type: "image/png", data: images[0].data } },
    { type: "text", text: "image description" },
  ]);
  assert.equal(hub.messageSession(lead.id, "ignored duplicate", { messageId: "image" }).delivered, true);
  assert.doesNotMatch(JSON.stringify(hub.transcript(lead.id)), /aW1hZ2U=/);
  done();
  assert.equal(work[2], "after image\n\n[a(팀원) 보고]\nolder report");
  assert.equal(inboxCount(), 0);
});

test("busy Claude lead accepts burst traffic FIFO and drains the burst in one turn", () => {
  const { hub, lead, a, b, done, report, inboxCount, work } = fixture();
  hub.messageLead(a.id, "first", "one");
  report(b, "second");
  hub.messageLead(a.id, "third", "three");
  assert.equal(inboxCount(), 3);
  assert.deepEqual(work, []);
  assert.deepEqual(hub.transcript(lead.id), []);
  done();
  assert.equal(inboxCount(), 0);
  assert.deepEqual(work, ["[a(팀원) 메시지]\nfirst\n\n[b(팀원) 보고]\nsecond\n\n[a(팀원) 메시지]\nthird"]);
  assert.equal(hub.transcript(lead.id).filter(e => e.kind === "user").length, 1);
});

test("Codex and Gemini wait for the old process to close before starting the next queued turn", () => {
  for (const provider of ["openai", "gemini"]) {
    const { hub, lead, a, b, proc, report, inboxCount, work } = fixture({ provider });
    if (provider === "gemini") {
      hub.spawnCli = () => proc;
      hub.startGemini(lead, "lead turn");
    }
    report(a, "first");
    report(b, "second");
    for (let index = 0; index < 3; index++) hub.checkTeams();
    assert.deepEqual(hub.transcript(lead.id), [], provider);
    if (provider === "gemini") {
      proc.stdout.write(JSON.stringify({ event: "result", result: { status: "OK", response: "finished" } }) + "\n");
    } else {
      hub.touch(lead, { status: "idle" });
      hub.endTurn(lead);
    }
    assert.equal(lead.status, "idle", provider);
    assert.equal(inboxCount(), 2, provider);
    assert.deepEqual(work, [], provider);
    proc.emit("close", 0);
    assert.deepEqual(work, ["[a(팀원) 보고]\nfirst\n\n[b(팀원) 보고]\nsecond"], provider);
    assert.equal(inboxCount(), 0, provider);
  }
});

test("full requests are explicit, sender reports stay pending in cross-sender order, and retries are idempotent", () => {
  const { hub, store, lead, a, b, done, report, inboxCount, work } = fixture({ limit: 1 });
  assert.deepEqual(hub.messageLead(a.id, "same text", "one"), { ok: true, delivered: false });
  assert.deepEqual(hub.messageLead(a.id, "same text", "one"), { ok: true, delivered: false, duplicate: true });
  assert.throws(() => hub.messageLead(a.id, "same text", "two"), e => e.status === 429 && e.code === "lead_inbox_full" && e.waiting === 1 && e.limit === 1);
  report(b, "private-pending report B");
  report(a, "private-pending report A");
  assert.equal(inboxCount(), 1);
  assert.equal(hub.rt(b.id).pendingReports.length, 1);
  assert.equal(hub.autoRemoveBlocked(b), "report");
  assert.doesNotMatch(JSON.stringify({ state: store.data, session: hub.publicSession(lead) }), /private-pending|same text/);
  done();
  assert.deepEqual(work, ["[a(팀원) 메시지]\nsame text\n\n[b(팀원) 보고]\nprivate-pending report B\n\n[a(팀원) 보고]\nprivate-pending report A"]);
  assert.equal(hub.rt(b.id).pendingReports.length, 0);
  assert.equal(inboxCount(), 0);
  assert.deepEqual(hub.messageLead(a.id, "same text", "one"), { ok: true, delivered: true, duplicate: true });
  assert.deepEqual(hub.messageLead(a.id, "same text", "two"), { ok: true, delivered: false });
  done();
  assert.equal(work[1], "[a(팀원) 메시지]\nsame text");
});

test("a team hold, Claude quota, and provider guard prevent draining until the hold clears", () => {
  const { hub, lead, a, done, inboxCount, messages } = fixture();
  let teamHeld = true, providerHeld = true, paused = true;
  hub.holdTeam = () => teamHeld;
  hub.pausedFor = () => paused;
  hub.providerHold = () => providerHeld ? "Provider quota" : null;
  hub.messageLead(a.id, "held");
  done();
  assert.equal(inboxCount(), 1);
  teamHeld = false;
  hub.checkTeams();
  paused = false;
  hub.checkTeams();
  assert.deepEqual(messages(), []);
  providerHeld = false;
  hub.checkTeams();
  assert.equal(lead.status, "running");
  assert.deepEqual(messages(), ["held"]);
});

test("a new report wakes an idle lead only once after restarting without inbox state", () => {
  const { hub, store, lead, a, report } = fixture();
  report(a, "old in-memory report");
  hub.touch(lead, { status: "idle" });
  const saved = JSON.stringify(diskView(store.data));
  assert.doesNotMatch(saved, /old in-memory report/);
  const restarted = new Hub({
    root: "/tmp", store: { data: JSON.parse(saved), save() {} }, models: hub.models, roles: [], port: 0, limits: hub.shared,
  });
  restarted.boardNote = () => "";
  const restored = restarted.get(lead.id);
  restarted.checkTeams();
  assert.equal(restarted.publicSession(restored).leadInboxCount, 0);
  assert.equal(restarted.live.has(lead.id), false);

  const starts = [];
  let accept;
  restarted.start = (s, text, _images, onStart) => {
    starts.push(text);
    accept = onStart;
    restarted.touch(s, { status: "running" });
  };
  restarted.rt(a.id).lastText = "new report";
  restarted.reportToParent(restarted.get(a.id));
  restarted.checkTeams();
  restarted.checkTeams();
  assert.deepEqual(starts, ["[a(팀원) 보고]\nnew report"]);
  assert.equal(restarted.publicSession(restored).leadInboxCount, 1);
  accept(true);
  assert.equal(restarted.publicSession(restored).leadInboxCount, 0);
  restarted.cancelAutoRemove(a.id);
});

test("a cancel or an errored turn holds the inbox until a new user instruction resumes delivery", () => {
  for (const outcome of ["cancel", "error"]) {
    const { hub, lead, a, done, inboxCount, work } = fixture({ limit: outcome === "error" ? 1 : 4 });
    hub.messageLead(a.id, outcome);
    if (outcome === "cancel") hub.interrupt(lead.id);
    else hub.onClaude(lead, { type: "result", is_error: true, result: "failed" });
    hub.checkTeams();
    assert.equal(inboxCount(), 1);
    assert.deepEqual(work, []);
    if (outcome === "error") {
      assert.throws(() => hub.messageSession(lead.id, "continue"), { status: 429, code: "lead_inbox_full" });
      assert.deepEqual(work, ["[a(팀원) 메시지]\nerror"]);
      hub.messageSession(lead.id, "continue");
      done();
      assert.equal(work[1], "continue");
    } else {
      hub.messageSession(lead.id, "continue");
      done();
      assert.deepEqual(work, ["continue\n\n[a(팀원) 메시지]\ncancel"]);
    }
    assert.equal(inboxCount(), 0);
  }
});

test("a queued report follows a reparent, including after its old lead is killed", () => {
  for (const killed of [false, true]) {
    const { hub, lead, a, add, attach, report, inboxCount, messages } = fixture();
    const newLead = add("other");
    attach(newLead);
    report(a, "move report");
    if (killed) hub.kill(lead.id);
    hub.setParent(a.id, newLead.id);
    assert.equal(inboxCount(), 0);
    assert.equal(inboxCount(newLead), 1);
    assert.deepEqual(messages(), []);
    hub.onClaude(newLead, { type: "result" });
    assert.deepEqual(messages(), ["move report"]);
  }
});

test("a card handoff drains the moved teammates' pending reports in order with the transferred board", async () => {
  const { hub, lead, a, b, add, report, inboxCount, work } = fixture();
  const next = add("next");
  next.status = "idle";
  hub.boardNote = Hub.prototype.boardNote;
  const card = await hub.setTask(lead.id, { title: "candidate", stage: "review" });
  report(b, "first");
  report(a, "second");

  hub.handoffTask(card.id, { fromLead: lead.id, toLead: next.id, sessionIds: [a.id, b.id] });
  assert.equal(inboxCount(lead), 0);
  assert.equal(work.length, 1);
  assert.match(work[0], /\nfirst\n[\s\S]*\nsecond\n/);
  assert.ok(work[0].includes(card.id));
  assert.equal(inboxCount(next), 0);
  for (const session of [a, b]) assert.equal(hub.rt(session.id).pendingReports.length, 0);
  assert.equal(hub.transcript(next.id).filter(e => e.kind === "user").length, 1);
});

test("handoff replaces only a queued finding confirmed resolved on a previous candidate", async () => {
  const { hub, lead, a, b, add, report, work } = fixture({ limit: 7 });
  const next = add("next");
  next.status = "idle";
  a.role = b.role = "review";
  hub.boardNote = Hub.prototype.boardNote;
  const oldCommit = "a".repeat(40);
  const currentCommit = "b".repeat(40);
  const card = await hub.setTask(lead.id, { title: "candidate", commit: oldCommit, stage: "review" });
  report(a, "aaaaaaa — must-fix 있음\nReopen the previous candidate");
  report(b, "Progress note mentioning aaaaaaa");
  await hub.setTask(lead.id, { title: "another card", commit: oldCommit, stage: "review" });
  report(b, "aaaaaaa — must-fix 있음\nFinding with two matching cards");
  await hub.setTask(lead.id, { id: card.id, commit: currentCommit, stage: "merge" });
  // Two cards with the same commit remain ambiguous after the first card advances.
  report(b, "aaaaaaa — must-fix 있음\nFinding after one of two cards advanced");
  report(b, "bbbbbbb — must-fix 있음\nCurrent candidate finding");
  report(b, "ccccccc — must-fix 있음\nUnattributed finding");
  hub.messageLead(a.id, "Explicit report", "report-1");

  const handoff = { fromLead: lead.id, toLead: next.id, sessionIds: [a.id, b.id] };
  assert.throws(() => hub.handoffTask(card.id, { ...handoff, resolvedReviewCommits: ["bbbbbbb"] }), { status: 400 });
  assert.equal(card.lead, lead.id);
  hub.handoffTask(card.id, { ...handoff, resolvedReviewCommits: [oldCommit] });
  assert.equal(work.length, 1);
  assert.doesNotMatch(work[0], /Reopen the previous candidate|Progress note|Finding with two matching cards|Finding after one of two cards advanced/);
  assert.match(work[0], /aaaaaaa.*해결/);
  assert.deepEqual([card.commit, card.stage], [currentCommit, "merge"]);
  for (const expected of ["Current candidate finding", "Unattributed finding", "Explicit report"]) {
    assert.ok(work[0].includes(expected), expected);
  }
  assert.equal(hub.transcript(next.id).filter(e => e.kind === "user").length, 1);
  assert.deepEqual(hub.messageLead(a.id, "Explicit report", "report-1"), { ok: true, delivered: true, duplicate: true });
});

for (const [name, abbreviated] of [
  ["a full-SHA finding reported after the board advanced", false],
  ["a finding recorded with only a short SHA and resolved by full SHA", true],
]) {
  test(`handoff resolves ${name}`, async () => {
    const { hub, lead, a, add, report, work } = fixture();
    const next = add("next");
    next.status = "idle";
    a.role = "review";
    hub.boardNote = Hub.prototype.boardNote;
    const previousCommit = "a".repeat(40);
    const currentCommit = "b".repeat(40);
    const reportedCommit = abbreviated ? previousCommit.slice(0, 7) : previousCommit;
    const card = await hub.setTask(lead.id, { title: "candidate", commit: reportedCommit, stage: "review" });
    if (abbreviated) {
      report(a, `${reportedCommit} — must-fix 있음\nPrevious finding`);
      assert.equal(hub.rt(a.id).pendingReports[0].review.commit, reportedCommit);
    }
    await hub.setTask(lead.id, { id: card.id, commit: currentCommit, stage: "merge" });
    if (!abbreviated) report(a, `${reportedCommit} — must-fix 있음\nPrevious finding`);
    report(a, `${currentCommit} — must-fix 있음\nCurrent finding`);

    hub.handoffTask(card.id, {
      fromLead: lead.id, toLead: next.id, sessionIds: [a.id], resolvedReviewCommits: [previousCommit],
    });
    assert.equal(work.length, 1);
    assert.doesNotMatch(work[0], /Previous finding/);
    assert.ok(work[0].includes(previousCommit));
    assert.match(work[0], /해결/);
    assert.match(work[0], /Current finding[\s\S]*set_task/);
    assert.deepEqual([card.commit, card.stage], [currentCommit, "merge"]);
  });
}

const commentUrl = "https://github.com/chanyee725/Dispatch/pull/71#issuecomment-7178180505";

for (const [name, heading, resolvedLength, old = "a".repeat(40), extraUnscoped = []] of [
  ["a unique abbreviated resolution SHA", sha => `${sha} — must-fix 있음`, 7],
  ["the automatic PR review heading", sha => `PR #71 \`${sha}\` — **must-fix 있음**`, 40],
  [
    "the exact delivered review result including type checks",
    () => "`d03b695220e7f3636403f8cd7bec8153c2a85362` — **must-fix 있음** · `ℹ pass 42` / `ℹ fail 0` · shared/web 타입 검사 각각 `exit 0`. [PR #71 독립 리뷰 댓글](https://github.com/chanyee725/Dispatch/pull/71#issuecomment-7178180505)",
    40,
    "d03b695220e7f3636403f8cd7bec8153c2a85362",
    [
      sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 42\` / \`ℹ fail 0\` · shared/web 타입 검사 각각 \`exit 0\`. See [PR 리뷰 댓글](${commentUrl})`,
      sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 42\` / \`ℹ fail 0\` · shared/web 타입 검사 각각 \`exit 0\`. [PR](https://github.com/chanyee725/Dispatch/pull/71)`,
    ],
  ],
  [
    "the delivered review result with the check summary and comment link",
    sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 42\` / \`ℹ fail 0\` · [PR 리뷰 댓글](${commentUrl})`,
    40,
    "d03b695220e7f3636403f8cd7bec8153c2a85362",
    [
      sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 42\` / \`ℹ fail 0\``,
      sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 42\` / \`ℹ fail 0\` · [PR](https://github.com/chanyee725/Dispatch/pull/71)`,
      sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 42\` · [PR 리뷰 댓글](${commentUrl})`,
    ],
  ],
  [
    "an equivalent review result with a single code span",
    sha => `\`${sha}\` — **must-fix 있음** · \`ℹ pass 41, ℹ fail 1\` · [댓글](${commentUrl})`,
    40,
  ],
  [
    "an equivalent review result with plain check counts and a bare comment link",
    sha => `\`${sha}\` — **must-fix 있음** · ℹ pass 42 · ℹ fail 0 · ${commentUrl}`,
    40,
  ],
]) {
  test(`handoff recognizes ${name}`, async () => {
    const { hub, lead, a, add, report, work } = fixture();
    const next = add("next");
    next.status = "idle";
    a.role = "review";
    const card = await hub.setTask(lead.id, { title: "candidate", commit: old, stage: "review" });
    report(a, `${heading(old)}\nPrevious finding`);
    const unscoped = [
      `See ${heading(old)}\nReview mentioned in a sentence`,
      `${heading(old)} in another report\nHeading with trailing prose`,
      ...extraUnscoped.map(format => format(old)),
    ];
    for (const text of unscoped) {
      report(a, text);
      assert.equal(hub.rt(a.id).pendingReports.at(-1).review, undefined);
    }
    await hub.setTask(lead.id, { id: card.id, commit: "b".repeat(40), stage: "merge" });

    hub.handoffTask(card.id, { fromLead: lead.id, toLead: next.id, sessionIds: [a.id], resolvedReviewCommits: [old.slice(0, resolvedLength)] });
    assert.equal(work.length, 1);
    assert.doesNotMatch(work[0], /Previous finding/);
    assert.ok(work[0].includes(old));
    assert.match(work[0], /해결/);
    assert.ok(work[0].endsWith(unscoped.at(-1)));
    for (const text of unscoped.slice(0, -1)) assert.ok(!work[0].includes(text), text);
  });
}

test("handoff preserves both findings when an abbreviated resolution SHA matches two candidates", async () => {
  const { hub, lead, a, add, report, work } = fixture();
  const next = add("next");
  next.status = "idle";
  a.role = "review";
  const prefix = "abcdef0";
  const first = prefix + "a".repeat(33);
  const second = prefix + "b".repeat(33);
  const card = await hub.setTask(lead.id, { title: "candidate", commit: first, stage: "review" });
  report(a, `${first} — must-fix 있음\nFirst finding`);
  await hub.setTask(lead.id, { id: card.id, commit: second });
  report(a, `${second} — must-fix 있음\nSecond finding`);
  await hub.setTask(lead.id, { id: card.id, commit: "c".repeat(40), stage: "merge" });

  hub.handoffTask(card.id, { fromLead: lead.id, toLead: next.id, sessionIds: [a.id], resolvedReviewCommits: [prefix] });
  assert.match(work[0], /First finding[\s\S]*Second finding/);
  assert.equal(work.length, 1);
});

test("handoff keeps ambiguous short findings when a full SHA resolves only one candidate", async () => {
  const { hub, lead, a, add, report, work } = fixture();
  const next = add("next");
  next.status = "idle";
  a.role = "review";
  const prefix = "abcdef0";
  const resolved = prefix + "a".repeat(33);
  const unresolved = prefix + "b".repeat(33);
  const card = await hub.setTask(lead.id, { title: "candidate", commit: prefix, stage: "review" });
  report(a, `${prefix} — must-fix 있음\nAmbiguous finding`);
  await hub.setTask(lead.id, { id: card.id, commit: resolved });
  report(a, `${resolved} — must-fix 있음\nResolved finding`);
  await hub.setTask(lead.id, { id: card.id, commit: unresolved });
  report(a, `${unresolved} — must-fix 있음\nUnresolved finding`);
  await hub.setTask(lead.id, { id: card.id, commit: "c".repeat(40), stage: "merge" });

  hub.handoffTask(card.id, {
    fromLead: lead.id, toLead: next.id, sessionIds: [a.id], resolvedReviewCommits: [resolved],
  });
  assert.match(work[0], /Ambiguous finding[\s\S]*해결[\s\S]*Unresolved finding/);
  assert.doesNotMatch(work[0], /Resolved finding/);
  assert.equal(work.length, 1);
});

test("accepted explicit messages follow a reparent with newer items even when the new inbox is full", () => {
  const { hub, lead, a, b, add, attach, done, report, inboxCount, work } = fixture({ limit: 2 });
  const next = add("next");
  attach(next);
  assert.deepEqual(hub.messageLead(a.id, "same", "first"), { ok: true, delivered: false });
  report(a, "report between");
  hub.setParent(a.id, null);
  assert.equal(hub.rt(a.id).pendingReports.length, 2);
  assert.equal(inboxCount(lead), 0);
  hub.messageSession(next.id, "new lead instruction");
  hub.setParent(b.id, next.id);
  report(b, "new lead report");
  hub.setParent(a.id, next.id);
  assert.deepEqual(hub.messageLead(a.id, "same", "first"), { ok: true, delivered: false, duplicate: true });
  assert.throws(() => hub.messageLead(a.id, "same", "second"), { status: 429, code: "lead_inbox_full" });
  done(lead);
  assert.deepEqual(work, []);
  done(next);
  assert.deepEqual(work, [
    "new lead instruction\n\n[a(팀원) 메시지]\nsame\n\n[a(팀원) 보고]\nreport between\n\n[b(팀원) 보고]\nnew lead report",
  ]);
  assert.equal(hub.rt(a.id).pendingReports.length, 0);
  hub.messageLead(a.id, "same", "second");
  done(next);
  assert.match(work.at(-1), /\nsame$/);
  assert.equal(hub.transcript(next.id).filter(e => e.kind === "user").length, 2);
});

test("a report acknowledged after teammate replacement is removed from the successor queue", () => {
  const { hub, lead, a, store, proc, work, done, report, inboxCount } = fixture();
  const reportText = "Final progress before replacement";
  const explicitText = "Explicit message before replacement";
  report(a, reportText);
  hub.messageLead(a.id, explicitText, "before-replacement");
  let acknowledge;
  const write = proc.stdin.write;
  proc.stdin.write = (line, callback) => {
    write(line);
    acknowledge = callback;
  };
  done(lead);
  assert.equal(typeof acknowledge, "function");
  assert.equal(inboxCount(), 2);

  store.data.settings.team.handoffMTokens = 2;
  a.usage.input = 2_000_000;
  a.longRun = { told: true };
  hub.send(a.id, "Continue after handoff");
  const successor = hub.sessions.find(s => s.rotatedFrom?.id === a.id);
  assert.ok(successor);
  assert.deepEqual(hub.messageLead(successor.id, explicitText, "before-replacement"), { ok: true, delivered: false, duplicate: true });
  done(successor);
  assert.equal(hub.autoRemoveBlocked(successor), "report");

  acknowledge();
  const pending = inboxCount();
  const cleanupArmed = Boolean(hub.rt(successor.id).autoRemove);
  proc.stdin.write = write;
  done(lead);

  assert.equal(work.filter(text => text.includes(reportText)).length, 1);
  assert.equal(work.filter(text => text.includes(explicitText)).length, 1);
  assert.equal(pending, 0);
  assert.equal(cleanupArmed, true);
  assert.deepEqual(hub.messageLead(successor.id, explicitText, "before-replacement"), { ok: true, delivered: true, duplicate: true });
  hub.cancelAutoRemove(successor.id);
});

test("if sending fails before dispatch, the head stays queued and the retry only appends once", () => {
  const { hub, lead, a, proc, done, inboxCount, messages } = fixture();
  hub.messageLead(a.id, "retry");
  const write = proc.stdin.write;
  proc.stdin.write = () => { throw new Error("pipe unavailable"); };
  done();
  hub.checkTeams();
  assert.equal(inboxCount(), 1);
  assert.deepEqual(hub.transcript(lead.id), []);
  proc.stdin.write = write;
  hub.checkTeams();
  assert.equal(inboxCount(), 0);
  assert.deepEqual(messages(), ["retry"]);
  assert.equal(hub.transcript(lead.id).filter(e => e.kind === "user").length, 1);
});

test("a failed CLI launch keeps reports pending and only records delivery after a successful retry", () => {
  for (const failure of ["throw", "spawn error", "closed before ready", "empty exit"]) {
    const { hub, lead, a, report, inboxCount } = fixture({ provider: "gemini" });
    delete hub.start;
    hub.rt(lead.id).proc = null;
    hub.touch(lead, { status: "idle" });
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    hub.spawnCli = () => {
      if (failure === "throw") throw new Error("launch failed");
      return proc;
    };
    report(a, "keep this report");
    if (failure === "spawn error") proc.emit("error", Object.assign(new Error("missing CLI"), { code: "ENOENT" }));
    if (failure === "closed before ready") proc.emit("close", 1);
    if (failure === "empty exit") proc.emit("close", 0);
    assert.equal(lead.status, "error", failure);
    assert.equal(inboxCount(), 1, failure);
    assert.equal(hub.rt(a.id).pendingReports.length, 1, failure);
    assert.equal(hub.autoRemoveBlocked(a), "report", failure);
    assert.equal(hub.rt(a.id).autoRemove, undefined, failure);
    assert.deepEqual(hub.transcript(lead.id).filter(e => e.kind === "user"), [], failure);

    const retry = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    hub.spawnCli = () => retry;
    hub.messageSession(lead.id, "resume");
    assert.equal(inboxCount(), 2, failure);
    retry.stdout.write(JSON.stringify({ event: "result", result: { status: "OK" } }) + "\n");
    assert.equal(inboxCount(), 0, failure);
    assert.equal(hub.rt(a.id).pendingReports.length, 0, failure);
    assert.ok(hub.rt(a.id).autoRemove, failure);
    assert.match(hub.transcript(lead.id).filter(e => e.kind === "user")[0].text, /^resume[\s\S]*keep this report$/);
    hub.cancelAutoRemove(a.id);
  }
});

for (const provider of ["claude", "gemini"]) {
  test(`${provider} init and startup errors keep a report pending until the first turn is accepted`, () => {
    const { hub, lead, a, report, inboxCount } = fixture({ provider });
    delete hub.start;
    hub.rt(lead.id).proc = null;
    hub.touch(lead, { status: "idle" });
    const claude = provider === "claude";
    const start = () => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
      });
      hub.spawnCli = () => proc;
      return {
        proc,
        emit: message => proc.stdout.write(JSON.stringify(message) + "\n"),
      };
    };
    const init = claude ? { type: "system", subtype: "init", session_id: "test" }
      : { event: "init", conversation_id: "test" };
    const assertPending = count => {
      assert.equal(inboxCount(), count);
      assert.equal(hub.rt(a.id).pendingReports.length, 1);
      assert.equal(hub.autoRemoveBlocked(a), "report");
      assert.equal(hub.rt(a.id).autoRemove, undefined);
      assert.deepEqual(hub.transcript(lead.id).filter(e => e.kind === "user"), []);
    };

    const first = start();
    report(a, "keep this report");
    first.emit(init);
    assertPending(1);
    first.emit(claude
      ? { type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Authentication failed" }] } }
      : { event: "step_update", step_update: { step_type: "user_input", state: "DONE" } });
    assertPending(1);
    first.emit(claude ? { type: "result", is_error: true, result: "Authentication failed" }
      : { event: "result", result: { status: "ERROR", error: "Authentication failed" } });
    if (!claude) first.proc.emit("close", 1);
    assertPending(1);

    const retry = start();
    hub.messageSession(lead.id, "resume");
    retry.emit(init);
    assertPending(2);
    retry.emit(claude ? { type: "assistant", message: { content: [{ type: "text", text: "Ready" }] } }
      : { event: "step_update", step_update: { step_type: "agent_response", text_delta: "Ready" } });
    assert.equal(inboxCount(), 0);
    assert.equal(hub.rt(a.id).pendingReports.length, 0);
    assert.ok(hub.rt(a.id).autoRemove);
    assert.match(hub.transcript(lead.id).find(e => e.kind === "user").text, /^resume[\s\S]*keep this report$/);
    hub.cancelAutoRemove(a.id);
  });
}

test("Codex keeps a rotated handoff and pending report until turn/start is accepted on retry", () => {
  const { hub, store, lead, a, add, report, inboxCount } = fixture({ provider: "openai" });
  delete hub.start;
  hub.rt(lead.id).proc = null;
  hub.rt(lead.id).lastText = "old handoff summary";
  store.data.settings.team.rotateLead = 2;
  hub.touch(lead, { status: "idle", providerSessionId: "old-thread", turnsSinceRotate: 2 });
  const start = () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
    });
    const requests = [];
    onJsonLines(proc.stdin, message => requests.push(message));
    hub.spawnCli = () => proc;
    const ready = () => {
      for (const message of [
        { id: 1, result: {} },
        { id: 2, result: { thread: { id: "thread" }, approvalPolicy: "never", sandbox: { type: "workspaceWrite" } } },
      ]) proc.stdout.write(JSON.stringify(message) + "\n");
    };
    const prompt = () => requests.find(message => message.method === "turn/start").params.input[0].text;
    return { proc, ready, requests, prompt };
  };

  const first = start();
  report(a, "codex pending");
  first.ready();
  assert.equal(first.requests[2].method, "thread/start");
  assert.match(first.prompt(), /old handoff summary[\s\S]*codex pending$/);
  assert.equal(inboxCount(), 1);
  first.proc.stdout.write(JSON.stringify({ id: 3, error: { message: "turn rejected" } }) + "\n");
  first.proc.emit("close", 0);
  assert.equal(lead.status, "error");
  assert.equal(hub.autoRemoveBlocked(a), "report");
  assert.deepEqual(hub.transcript(lead.id).filter(e => e.kind === "user"), []);

  const retry = start();
  const newer = add("newer", lead.id);
  hub.messageLead(newer.id, "later");
  hub.messageSession(lead.id, "resume");
  retry.ready();
  assert.equal(retry.requests[2].method, "thread/resume");
  assert.match(retry.prompt(), /^\[역할\][\s\S]*old handoff summary[\s\S]*resume[\s\S]*codex pending[\s\S]*later$/);
  assert.equal(inboxCount(), 3);
  retry.proc.stdout.write(JSON.stringify({ id: 3, result: { turn: { id: "turn" } } }) + "\n");
  assert.equal(inboxCount(), 0);
  assert.equal(hub.rt(newer.id).pendingReports.length, 0);
  const user = hub.transcript(lead.id).filter(e => e.kind === "user");
  assert.equal(user.length, 1);
  assert.match(user[0].text, /resume[\s\S]*codex pending[\s\S]*later$/);

  retry.proc.stdout.write(JSON.stringify({
    method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } },
  }) + "\n");
  retry.proc.emit("close", 0);
  assert.equal(hub.transcript(lead.id).filter(e => e.kind === "user").length, 1);
  assert.equal(lead.rotations, 1);
  hub.cancelAutoRemove(a.id);
});

test("a Claude pipe write callback failure leaves the report queued", () => {
  const { hub, lead, a, proc, done, report, inboxCount } = fixture();
  let complete;
  proc.stdin.write = (_line, callback) => { complete = callback; };
  report(a, "wait for pipe write");
  done();
  assert.equal(inboxCount(), 1);
  assert.equal(hub.autoRemoveBlocked(a), "report");
  complete(new Error("broken pipe"));
  assert.equal(lead.status, "error");
  assert.equal(inboxCount(), 1);
  assert.deepEqual(hub.transcript(lead.id).filter(e => e.kind === "user"), []);
  assert.equal(hub.rt(a.id).autoRemove, undefined);
});

test("maxLeadInbox is validated as a team setting", () => {
  const { store } = fixture();
  const options = { roles: [], models: [] };
  assert.equal(patchTeam(store, { maxLeadInbox: 1 }, options).maxLeadInbox, 1);
  assert.equal(patchTeam(store, { maxLeadInbox: 100 }, options).maxLeadInbox, 100);
  for (const value of [0, 101, "invalid"]) {
    assert.throws(() => patchTeam(store, { maxLeadInbox: value }, options), e => e.status === 400);
  }
});

test("lead replacement moves the queue with its teammates and board tasks, and runs the handoff first", () => {
  const { hub, lead, a, b, done, report, inboxCount, work, store } = fixture({ limit: 2 });
  store.data.settings.team.handoffMTokens = 2;
  lead.usage.input = 2_000_000;
  store.data.tasks.T = { lead: lead.id };
  hub.messageLead(a.id, "first", "one");
  hub.messageSession(lead.id, "user instruction", { messageId: "user-1" });
  report(b, "second");
  done();
  const successor = hub.sessions.find(s => s.rotatedFrom?.id === lead.id);
  assert.ok(successor);
  assert.equal(a.parent, successor.id);
  assert.equal(b.parent, successor.id);
  assert.equal(store.data.tasks.T.lead, successor.id);
  assert.equal(inboxCount(successor), 2);
  assert.equal(work.length, 1);
  assert.match(work[0], /이전 세션/);
  assert.doesNotMatch(work[0], /first|second|user instruction/);
  assert.deepEqual(hub.messageLead(a.id, "first", "one"), { ok: true, delivered: false, duplicate: true });
  assert.deepEqual(hub.messageSession(successor.id, "user instruction", { messageId: "user-1" }), { ok: true, delivered: false, duplicate: true });
  done(successor);
  assert.equal(work.length, 2);
  assert.equal(work[1], "user instruction\n\n[a(팀원) 메시지]\nfirst\n\n[b(팀원) 보고]\nsecond");
  assert.equal(inboxCount(successor), 0);
});

test("the HTTP route returns structured backpressure with no payload, and retries the same ID safely", async () => {
  const { hub, a, done } = fixture({ limit: 1 });
  const post = messagePost(hub, `/api/sessions/${a.id}/to-lead`);
  assert.deepEqual(await post({ text: "queued", messageId: "one" }), { status: 200, body: { ok: true, delivered: false } });
  const full = await post({ text: "keep at sender", messageId: "two" });
  assert.equal(full.status, 429);
  assert.equal(full.body.code, "lead_inbox_full");
  assert.equal(full.body.waiting, 1);
  assert.equal(full.body.limit, 1);
  assert.doesNotMatch(JSON.stringify(full.body), /keep at sender/);
  done();
  assert.deepEqual(await post({ text: "keep at sender", messageId: "two" }), { status: 200, body: { ok: true, delivered: false } });
  assert.deepEqual(await post({ text: "keep at sender", messageId: "two" }), { status: 200, body: { ok: true, delivered: false, duplicate: true } });
});

test("busy lead HTTP user requests share backpressure while guards hold delivery", async () => {
  const { hub, lead, a, done, report, inboxCount, work } = fixture({ limit: 3 });
  const post = messagePost(hub, `/api/sessions/${lead.id}/message`);
  const postUser = messageId => post({ text: "same instruction", messageId });
  const accepted = { status: 200, body: { ok: true, delivered: false } };
  const duplicate = { status: 200, body: { ok: true, delivered: false, duplicate: true } };
  assert.deepEqual(await postUser("user-1"), accepted);
  report(a, "teammate report");
  assert.deepEqual(await postUser("user-2"), accepted);
  assert.deepEqual(await postUser("user-1"), duplicate);
  const full = await postUser("user-3");
  assert.equal(full.status, 429);
  assert.deepEqual([full.body.code, full.body.waiting, full.body.limit], ["lead_inbox_full", 3, 3]);
  assert.deepEqual(hub.transcript(lead.id), []);
  hub.pausedFor = () => true;
  done();
  assert.equal(inboxCount(), 3);
  assert.deepEqual(work, []);
  hub.pausedFor = () => false;
  hub.checkTeams();
  assert.deepEqual(work, ["same instruction\n\nsame instruction\n\n[a(팀원) 보고]\nteammate report"]);
  assert.deepEqual(await postUser("user-3"), accepted);
  assert.deepEqual(await postUser("user-1"), { status: 200, body: { ok: true, delivered: true, duplicate: true } });
  done();
  assert.equal(inboxCount(), 0);
  assert.equal(work[1], "same instruction");
  assert.equal(hub.transcript(lead.id).filter(e => e.kind === "user").length, 2);

  const worker = fixture({ provider: "openai" });
  worker.attach(worker.a);
  worker.hub.touch(worker.a, { status: "running" });
  const busy = await messagePost(worker.hub, `/api/sessions/${worker.a.id}/message`)({ text: "worker instruction" });
  assert.equal(busy.status, 400);
  assert.deepEqual(worker.hub.transcript(worker.a.id), []);
});

test("waiting-teammate delivers operator instructions FIFO before older reports once the hold clears", async () => {
  const { hub, lead, a, b, done, report, inboxCount, work } = fixture({ limit: 4 });
  const post = messagePost(hub, `/api/sessions/${lead.id}/message`);
  hub.touch(b, { status: "running" });
  hub.pausedFor = () => true;
  report(a, "older report");
  await post({ text: "first instruction", messageId: "user-1" });
  done();
  assert.equal(hub.publicSession(lead).state, "waiting-teammate");

  await post({ text: "second instruction", messageId: "user-2" });
  assert.deepEqual(work, []);
  assert.equal(inboxCount(), 3);

  const perms = hub.rt(lead.id).perms;
  perms.set("permission", { requestId: "permission", tool: "Bash" });
  hub.pausedFor = () => false;
  hub.checkTeams();
  assert.deepEqual(work, []);
  perms.clear();
  hub.checkTeams();
  assert.deepEqual(work, ["first instruction\n\nsecond instruction\n\n[a(팀원) 보고]\nolder report"]);
  assert.equal(inboxCount(), 0);
});

test("a lead receives the web answer before reports queued during the question", async () => {
  const { hub, lead, a, done, report, work } = fixture();
  const post = messagePost(hub, `/api/sessions/${lead.id}/message`);
  report(a, "older report");
  hub.rt(lead.id).lastText = "어느 경로로 갈까요?";
  done();
  assert.equal(hub.publicSession(lead).state, "waiting");
  assert.deepEqual(work, []);
  assert.equal((await post({ text: "격리 환경" })).status, 200);
  assert.deepEqual(work, ["격리 환경"]);
  done();
  assert.match(work[1], /older report$/);
});

test("a teammate's web answer waits for its Codex process to close after a final question", async () => {
  const { hub, a, attach, work } = fixture({ provider: "openai" });
  const proc = attach(a);
  hub.touch(a, { status: "running" });
  hub.rt(a.id).lastText = "어느 경로로 갈까요?";
  hub.touch(a, { status: "idle" });
  hub.endTurn(a);

  const post = messagePost(hub, `/api/sessions/${a.id}/message`);
  assert.deepEqual((await post({ text: "격리 환경" })).body, { ok: true, delivered: false });
  assert.deepEqual(work, []);
  proc.emit("close", 0);
  assert.deepEqual(work, ["격리 환경"]);
});

test("lead HTTP responses distinguish acceptance, delivery and retries", async () => {
  const { hub, lead, a, proc, done, work } = fixture();
  const toLead = messagePost(hub, `/api/sessions/${a.id}/to-lead`);
  const toSession = messagePost(hub, `/api/sessions/${lead.id}/message`);
  const report = { text: "report", messageId: "report" };
  const instruction = { text: "instruction", messageId: "instruction" };

  assert.deepEqual(await toLead(report), { status: 200, body: { ok: true, delivered: false } });
  done();
  assert.deepEqual(await toLead(report), { status: 200, body: { ok: true, delivered: true, duplicate: true } });
  done();

  const write = proc.stdin.write;
  let confirm;
  proc.stdin.write = (line, callback) => { confirm = () => write(line, callback); };
  assert.deepEqual(await toSession(instruction), { status: 200, body: { ok: true, delivered: false } });
  assert.deepEqual(await toSession(instruction), { status: 200, body: { ok: true, delivered: false, duplicate: true } });
  confirm();
  assert.deepEqual(await toSession(instruction), { status: 200, body: { ok: true, delivered: true, duplicate: true } });
  assert.equal(work.length, 2);
  proc.stdin.write = write;
  done();
  assert.deepEqual(await toSession({ text: "immediate" }), { status: 200, body: { ok: true, delivered: true } });
  assert.deepEqual(await toLead(instruction), { status: 200, body: { ok: true, delivered: false } });
});

test("repeated quota interrupts of one teammate turn enqueue one handoff", () => {
  const { hub, a, done, attach, inboxCount, work } = fixture();
  attach(a);
  hub.touch(a, { status: "running" });
  hub.interrupt(a.id, { pause: true });
  hub.interrupt(a.id, { pause: true });
  assert.equal(inboxCount(), 1);
  done();
  assert.equal(work.length, 1);
  assert.match(work[0], /팀원\) 중단/);
});
