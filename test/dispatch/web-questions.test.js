import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApp } from "../../server/app.js";
import { modules } from "../../server/modules.js";
import { fakeCliBin, fakeSpawner, until } from "../fixtures/fake-cli/index.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const QUESTION = "어느 경로로 갈까요?";
const CHOICE = "격리 환경";
const OPTIONS = [{ label: CHOICE }, { label: "개발 환경" }];
const questions = [{ id: "path", question: QUESTION, header: "환경", options: OPTIONS }];
const plain = `질문 1/1: ${QUESTION}\n1. ${CHOICE}\n2. 개발 환경`;
const codexIds = { threadId: "fake-codex-thread", turnId: "fake-codex-turn" };
const codexCompleted = {
  method: "turn/completed", params: { threadId: codexIds.threadId, turn: { id: codexIds.turnId, status: "completed" } },
};
const MODEL = { claude: "claude-haiku-5-5", openai: "gpt-fake", gemini: "gemini-4-hydrogen-low" };
const BIN = { claude: "claude", openai: "codex", gemini: "agy" };
const MODES = { claude: ["manual", "acceptEdits", "auto", "plan"], openai: ["auto", "plan"], gemini: ["acceptEdits", "auto", "plan"] };

function claudeText(text) {
  return [
    { type: "assistant", message: { content: [{ type: "text", text }] } },
    { type: "result", subtype: "success" },
  ];
}

function structured(provider) {
  if (provider === "claude") return [
    { type: "control_request", request_id: "ask", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions } } },
  ];
  if (provider === "openai") return [
    { id: 10, method: "item/tool/requestUserInput", params: { ...codexIds, questions } },
  ];
  return [
    { event: "init", conversation_id: "fake-agy-question" },
    { event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "ask_user", tool_info: { parameters: { questions } } } },
    { event: "result", result: { status: "SUCCESS", response: "", denied_actions: [{ display_name: "ask_user" }] } },
  ];
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "dispatch-web-questions-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-qb", "develop");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir);
  const fake = fakeCliBin({ scenarios: { claude: [], codex: [], agy: [] } });
  const abort = new AbortController();
  let app;
  t.after(async () => {
    abort.abort();
    await app?.close();
    fake.cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const put = (provider, lines) => writeFileSync(fake.env[`FAKE_CLI_SCENARIO_${BIN[provider].toUpperCase()}`], lines.map(line => JSON.stringify(line)).join("\n"));
  const spawn = fakeSpawner(fake);
  const inputs = [];
  const connected = { installed: true, connected: true };
  const moduleList = modules.map(module => {
    if (module.name === "notifications") return { ...module, setup: ctx => module.setup(ctx, { notify: () => {} }) };
    if (module.name !== "dispatch") return module;
    return { ...module, setup: ctx => module.setup(ctx, {
      limitsFile: join(root, "limits.json"), claudeAccount: async () => null,
      providerStatus: async () => Object.fromEntries(Object.keys(BIN).map(provider => [provider, connected])),
      codexModels: async () => [{ id: MODEL.openai, provider: "openai", efforts: ["low"] }],
      spawnCli(name, args, opts) {
        const proc = spawn(name, args, opts);
        const id = opts.env?.DRAWING_SESSION;
        if (id && name === "agy") inputs.push({ id, args });
        if (id && proc.stdin) {
          const write = proc.stdin.write.bind(proc.stdin);
          proc.stdin.write = (line, ...rest) => {
            inputs.push({ id, message: JSON.parse(line) });
            return write(line, ...rest);
          };
        }
        return proc;
      },
    }) };
  });
  app = await createApp({ workspaceDir, projectMode: true }, { publicDir: join(ROOT, "public"), moduleList });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (route, body, headers = { "x-dispatch": "1" }) => {
    const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const { hub, store } = app.ctx.modules.dispatch;
  store.data.settings.team = { ...store.data.settings.team, autoRemoveDone: false };
  for (const provider of Object.keys(BIN)) assert.equal((await post(`/api/providers/${provider}/login`)).body.connected, true);
  const stream = await fetch(base + "/api/events", { signal: abort.signal });
  assert.equal(stream.status, 200);
  assert.equal(app.ctx.hub.size, 1);
  assert.ok(app.ctx.modules.notifications.routes);
  void stream.body.pipeTo(new WritableStream()).catch(() => {});
  const offers = [];
  app.ctx.hub.onBroadcast((event, data) => { if (event === "notification-offer" && data.question) offers.push(data); });
  const start = async (provider, perm, lines, parent = null) => {
    put(provider, lines);
    const result = await post("/api/sessions", {
      items: [{ role: parent ? "test" : "lead", model: MODEL[provider], perm }],
      parent, worktree: false, commonPrompt: "fixture",
    });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.sessions[0].id;
  };
  const lead = await start("claude", "manual", claudeText("준비됐어요."));
  await until(() => hub.get(lead).status === "idle");
  return { base, hub, lead, inputs, offers, start, post, put, root, store };
}

test("fake providers route supported structured questions and a teammate's plain question to the original session", async t => {
  const { hub, inputs, lead, offers, post, put, start } = await fixture(t);
  const wire = id => inputs.filter(input => input.id === id);
  for (const [provider, modes] of Object.entries(MODES)) {
    for (const perm of modes) {
      const leadInputs = wire(lead).length;
      const id = await start(provider, perm, structured(provider), lead);
      await until(() => offers.some(offer => offer.sessionId === id));
      const view = hub.publicSession(hub.get(id));
      assert.equal(view.state, "waiting", `${provider} ${perm}`);
      assert.equal(wire(lead).length, leadInputs);
      assert.equal(hub.rt(id).pendingReports.length, 0);
      assert.equal(offers.filter(offer => offer.sessionId === id).length, 1);
      if (provider === "gemini") {
        assert.equal(view.pending.length, 0);
        assert.equal(view.ask, `질문 1/1: ${QUESTION}`);
        await until(() => !hub.rt(id).proc);
        put(provider, [{ event: "result", result: { status: "SUCCESS", response: "적용했어요." } }]);
        assert.equal((await post(`/api/sessions/${id}/message`, { text: CHOICE })).status, 200);
        await until(() => wire(id).length === 2);
        assert.ok(wire(id)[1].args.includes("fake-agy-question"));
        assert.ok(wire(id)[1].args.includes(CHOICE));
        await until(() => !hub.rt(id).proc && hub.get(lead).status === "idle");
      } else {
        const [{ requestId }] = view.pending;
        const route = `/api/sessions/${id}/permission`;
        const body = { requestId, behavior: "allow", answers: { "question:0": CHOICE } };
        assert.equal((await post(route, body, {})).status, 403);
        if (provider === "openai") assert.equal((await post(route, { ...body, answers: {} })).status, 400);
        assert.equal((await post(route, body)).status, 200);
        const wireAnswer = wire(id).at(-1).message;
        if (provider === "claude") {
          assert.deepEqual(wireAnswer.response.response.updatedInput.answers, { [QUESTION]: CHOICE });
        } else {
          assert.deepEqual(wireAnswer, { id: 10, result: { answers: { path: { answers: [CHOICE] } } } });
        }
        assert.equal((await post(route, body)).status, 400);
      }
      hub.kill(id);
    }
  }

  const leadInputs = wire(lead).length;
  const id = await start("claude", "auto", claudeText(plain), lead);
  await until(() => offers.some(offer => offer.sessionId === id));
  assert.equal(hub.publicSession(hub.get(id)).state, "waiting");
  assert.equal(wire(lead).length, leadInputs);
  assert.equal((await post(`/api/sessions/${id}/message`, { text: CHOICE })).status, 200);
  assert.equal(wire(id).at(-1).message.message.content, CHOICE);
});

test("Codex form responses preserve the server request ID and approval and URL requests remain refused", async t => {
  const { hub, inputs, lead, offers, post, start } = await fixture(t);
  const rpc = (id, method, params) => ({ id, method, params: { ...codexIds, ...params } });
  const id = await start("openai", "plan", [
    rpc(20, "item/commandExecution/requestApproval", {}),
    rpc(21, "mcpServer/elicitation/request", { mode: "url", url: "https://example.invalid" }),
    rpc(22, "item/tool/requestUserInput", { turnId: "old-turn", questions }),
    rpc(23, "mcpServer/elicitation/request", {
      mode: "form", message: QUESTION,
      requestedSchema: { type: "object", properties: { path: { type: "string", enum: OPTIONS.map(o => o.label) } }, required: ["path"] },
    }),
  ], lead);
  await until(() => offers.some(offer => offer.sessionId === id));
  const [{ requestId }] = hub.publicSession(hub.get(id)).pending;
  const route = `/api/sessions/${id}/permission`;
  const answer = value => post(route, { requestId, behavior: "allow", answers: { "question:0": value } });
  assert.equal((await answer("없는 선택지")).status, 400);
  assert.equal((await answer(CHOICE)).status, 200);
  const wire = inputs.filter(input => input.id === id).map(input => input.message);
  assert.equal(wire.find(message => message.method === "thread/start").params.approvalPolicy, "never");
  assert.equal(wire.find(message => message.id === 20).error.code, -32000);
  assert.deepEqual(wire.find(message => message.id === 21).result, { action: "cancel", content: null, _meta: null });
  assert.equal(wire.find(message => message.id === 22).error.code, -32000);
  assert.deepEqual(wire.find(message => message.id === 23).result, { action: "accept", content: { path: CHOICE }, _meta: null });
});

test("a Codex request ID replay cannot answer a new process that reuses the wire ID", async t => {
  const { hub, inputs, lead, post, put, root, start } = await fixture(t);
  const gate = join(root, "complete-first-turn");
  const ask = items => ({ id: 0, method: "item/tool/requestUserInput", params: { ...codexIds, questions: items } });
  const id = await start("openai", "plan", [ask(questions), { $waitFor: gate }, codexCompleted], lead);
  const pending = () => hub.publicSession(hub.get(id)).pending;
  await until(() => pending().length === 1);
  const first = pending()[0].requestId;
  const reply = requestId => post(`/api/sessions/${id}/permission`, { requestId, behavior: "allow", answers: { "question:0": CHOICE } });
  assert.equal((await reply(first)).status, 200);
  writeFileSync(gate, "");
  await until(() => !hub.rt(id).proc);
  assert.equal(pending().length, 0);

  put("openai", [ask([{ ...questions[0], id: "second", question: "Which second path?" }])]);
  assert.equal((await post(`/api/sessions/${id}/message`, { text: "New question" })).status, 200);
  await until(() => pending().length === 1);
  const second = pending()[0].requestId;
  assert.equal((await reply(first)).status, 400);
  assert.notEqual(second, first);
  assert.equal(pending()[0].requestId, second);
  const replies = () => inputs.filter(input => input.id === id && input.message?.id === 0);
  assert.equal(replies().length, 1);
  assert.equal((await reply(second)).status, 200);
  assert.deepEqual(replies()[1].message, { id: 0, result: { answers: { second: { answers: [CHOICE] } } } });
});

test("a full lead inbox leaves the web question waiting and batches reports in order after the answer", async t => {
  const { hub, inputs, post, put, root, start, store } = await fixture(t);
  store.data.settings.team.maxLeadInbox = 1;
  const gate = join(root, "ask-after-reports");
  const lead = await start("openai", "plan", [
    { $waitFor: gate },
    { method: "item/completed", params: { ...codexIds, item: { type: "agentMessage", id: "ask", text: QUESTION } } },
    codexCompleted,
  ]);
  const turns = () => inputs.filter(input => input.id === lead && input.message?.method === "turn/start")
    .map(input => input.message.params.input[0].text);
  const first = "First queued report.";
  const second = "Second queued report.";
  for (const text of [first, second]) {
    const worker = await start("claude", "auto", claudeText(text), lead);
    await until(() => hub.rt(worker).pendingReports.length === 1);
  }
  assert.equal(hub.leadInboxSize(hub.get(lead)), 1);
  writeFileSync(gate, "");
  await until(() => hub.get(lead).asksUser && !hub.rt(lead).proc);
  assert.equal(hub.publicSession(hub.get(lead)).state, "waiting");
  assert.equal(turns().length, 1);

  put("openai", [codexCompleted]);
  const route = `/api/sessions/${lead}/message`;
  const answer = { text: CHOICE, messageId: "web-answer" };
  const holdTeam = hub.holdTeam;
  hub.holdTeam = id => id === lead || holdTeam?.(id);
  assert.deepEqual(await post(route, answer), { status: 200, body: { ok: true, delivered: false } });
  assert.deepEqual(await post(route, answer), { status: 200, body: { ok: true, delivered: false, duplicate: true } });
  assert.equal((await post(route, { ...answer, messageId: "second-answer" })).status, 409);
  assert.equal(turns().length, 1);
  assert.equal(hub.publicSession(hub.get(lead)).state, "waiting");

  hub.holdTeam = holdTeam;
  hub.drainLeadInbox(hub.get(lead));
  await until(() => turns().length === 3 && !hub.rt(lead).proc);
  assert.equal(turns()[1], CHOICE);
  const batch = turns()[2];
  assert.ok(batch.includes(first));
  assert.ok(batch.indexOf(second) > batch.indexOf(first));
  assert.equal(hub.leadInboxSize(hub.get(lead)), 0);
});

for (const limit of [1, 4]) {
  for (const retry of [true, false]) {
    test(`a web answer survives CLI startup failure with inbox limit ${limit} and ${retry ? "the same ID" : "a new request"}`, async t => {
      const { hub, inputs, post, put, root, start, store } = await fixture(t);
      store.data.settings.team.maxLeadInbox = limit;
      const gate = join(root, "pending-question");
      const id = await start("openai", "plan", [
        { $waitFor: gate },
        { method: "item/completed", params: { ...codexIds, item: { type: "agentMessage", id: "ask", text: QUESTION } } },
        codexCompleted,
      ]);
      const lead = hub.get(id);
      const turns = () => inputs.filter(input => input.id === id && input.message?.method === "turn/start")
        .map(input => input.message.params.input[0].text);
      const reports = ["First synthetic report.", "Second synthetic report."];
      for (const report of reports) {
        const worker = await start("claude", "auto", claudeText(report), id);
        await until(() => hub.rt(worker).pendingReports.length === 1);
      }
      assert.equal(hub.leadInboxSize(lead), Math.min(limit, reports.length));
      writeFileSync(gate, "");
      await until(() => lead.asksUser && !hub.rt(id).proc);

      const route = `/api/sessions/${id}/message`;
      const answer = { text: CHOICE, messageId: "answer" };
      const accepted = { status: 200, body: { ok: true, delivered: false } };
      const cwd = lead.cwd;
      lead.cwd = join(root, "missing-workdir");
      assert.deepEqual(await post(route, answer), accepted);
      assert.equal(lead.status, "error");
      assert.equal(lead.asksUser, false);
      assert.equal(turns().length, 1);
      assert.deepEqual(await post(route, answer), {
        status: 200, body: { ok: true, delivered: false, duplicate: true },
      });
      assert.equal(lead.status, "error");

      lead.cwd = cwd;
      put("openai", [codexCompleted]);
      const instruction = { text: "Synthetic resume instruction.", messageId: "resume" };
      const recovery = await post(route, retry ? answer : instruction);
      if (retry) {
        assert.equal(recovery.status, 200);
        assert.equal(recovery.body.duplicate, true);
      } else if (limit === 1) {
        assert.equal(recovery.status, 429);
        assert.equal(recovery.body.code, "lead_inbox_full");
      } else {
        assert.equal(recovery.status, 200);
      }
      assert.notEqual(lead.status, "error");
      await until(() => turns().length >= 2);
      assert.equal(turns()[1], CHOICE);
      const instructionAccepted = !retry && limit > 1;
      await until(() => turns().length >= 3 && !hub.rt(id).proc);
      const batch = turns()[2];
      if (instructionAccepted) assert.ok(batch.startsWith(instruction.text + "\n\n"));
      assert.ok(batch.includes(reports[0]));
      assert.ok(batch.indexOf(reports[1]) > batch.indexOf(reports[0]));
      assert.deepEqual(await post(route, answer), {
        status: 200, body: { ok: true, delivered: true, duplicate: true },
      });
      assert.equal(hub.leadInboxSize(lead), 0);
      assert.equal(turns().length, 3);
    });
  }
}

const browserEnabled = process.env.DRAW_E2E === "1" && process.env.CHROME && process.env.PLAYWRIGHT_CORE;
test("headless: notifications open the exact web question and submit into the asking session", { skip: !browserEnabled }, async t => {
  const { base, hub, lead, inputs, put, start } = await fixture(t);
  const { chromium } = await import(pathToFileURL(join(process.env.PLAYWRIGHT_CORE, "index.mjs")));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    localStorage.setItem("drawing:alerts", "1");
    window.questionNotices = [];
    window.Notification = class extends EventTarget {
      static permission = "granted";
      constructor(title, options) {
        super();
        if (options.body === "세션이 답을 기다려요") window.questionNotices.push(this);
      }
      close() {}
    };
  });
  await page.goto(base + "/dispatch");
  await page.getByRole("heading", { name: "세션 보드" }).waitFor();
  const answer = async (id, index, route, choice) => {
    await page.waitForFunction(i => window.questionNotices.length > i, index);
    await page.evaluate(i => window.questionNotices[i].onclick(), index);
    const dialog = page.locator(`dialog[data-agent-live="${id}"]`);
    const card = dialog.getByRole("region", { name: "답할 것" });
    await card.getByRole("button", { name: choice, exact: true }).waitFor();
    assert.equal(await dialog.getByRole("tab", { name: "대화" }).getAttribute("aria-selected"), "true");
    const response = page.waitForResponse(r => r.url().endsWith(`/sessions/${id}/${route}`) && r.request().method() === "POST");
    await card.getByRole("button", { name: choice, exact: true }).click();
    assert.equal((await response).status(), 200);
  };
  const other = "임시 환경";
  const codex = await start("openai", "plan", [
    ...structured("openai"),
    { id: 11, method: "item/tool/requestUserInput", params: { ...codexIds, questions: [
      { id: "alternate", question: "어느 임시 경로를 쓸까요?", options: [{ label: other }] },
    ] } },
  ], lead);
  await answer(codex, 1, "permission", other);
  await answer(codex, 0, "permission", CHOICE);
  assert.deepEqual(inputs.find(input => input.id === codex && input.message?.id === 11).message.result,
    { answers: { alternate: { answers: [other] } } });
  const claude = await start("claude", "manual", structured("claude"), lead);
  await answer(claude, 2, "permission", CHOICE);
  const control = inputs.find(input => input.id === claude && input.message?.type === "control_response").message;
  assert.deepEqual(control.response.response.updatedInput.answers, { [QUESTION]: CHOICE });
  const gemini = await start("gemini", "plan", structured("gemini"), lead);
  await until(() => hub.get(gemini).turns === 1 && !hub.rt(gemini).proc);
  put("gemini", [{ event: "result", result: { status: "SUCCESS", response: "적용했어요." } }]);
  await answer(gemini, 3, "message", CHOICE);
  await until(() => inputs.filter(input => input.id === gemini).length === 2);
  const resume = inputs.filter(input => input.id === gemini)[1].args;
  assert.ok(resume.includes("fake-agy-question"));
  assert.ok(resume.some(arg => arg.includes(`답: ${CHOICE}`)));
});

test("headless: secret Codex input stays masked when revisiting a question before submission", { skip: !browserEnabled }, async t => {
  const { base, hub, lead, inputs, start } = await fixture(t);
  const { chromium } = await import(pathToFileURL(join(process.env.PLAYWRIGHT_CORE, "index.mjs")));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    localStorage.setItem("drawing:alerts", "1");
    window.questionNotice = null;
    window.Notification = class extends EventTarget {
      static permission = "granted";
      constructor(_title, options) {
        super();
        if (options.body === "세션이 답을 기다려요") window.questionNotice = this;
      }
      close() {}
    };
  });
  await page.goto(base + "/dispatch");
  await page.getByRole("heading", { name: "세션 보드" }).waitFor();
  const value = "synthetic hidden answer";
  const id = await start("openai", "plan", [{
    id: 9, method: "item/tool/requestUserInput", params: { ...codexIds, questions: [
      { id: "secret", header: "Secret", question: "Enter a hidden value", isSecret: true, options: null },
      ...questions,
    ] },
  }], lead);
  await page.waitForFunction(() => window.questionNotice?.onclick);
  await page.evaluate(() => window.questionNotice.onclick());
  const dialog = page.locator(`dialog[data-agent-live="${id}"]`);
  const card = dialog.getByRole("region", { name: "답할 것" });
  const direct = card.getByRole("button", { name: "직접 입력", exact: true });
  const input = card.getByLabel("질문 1에 직접 입력");
  await direct.click();
  assert.equal(await input.getAttribute("type"), "password");
  await input.fill(value);
  assert.equal(await input.getAttribute("value"), null);
  await card.getByRole("button", { name: "확인", exact: true }).click();
  await card.getByRole("tab", { name: /Secret/ }).click();
  assert.equal((await dialog.innerText()).includes(value), false);
  await direct.click();
  assert.equal(await input.getAttribute("type"), "password");
  assert.equal(await input.inputValue(), value);
  assert.equal(await input.getAttribute("value"), null);
  await input.press("Escape");
  await card.getByRole("tab", { name: /환경/ }).click();
  const submitted = page.waitForResponse(r => r.url().endsWith(`/sessions/${id}/permission`) && r.request().method() === "POST");
  await card.getByRole("button", { name: CHOICE, exact: true }).click();
  assert.equal((await submitted).status(), 200);
  const reply = inputs.find(input => input.id === id && input.message?.id === 9).message;
  assert.deepEqual(reply.result.answers.secret, { answers: [value] });
  await card.waitFor({ state: "hidden" });
  assert.equal((await dialog.innerText()).includes(value), false);
  assert.equal(JSON.stringify(hub.transcript(id)).includes(value), false);
});
