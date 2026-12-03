import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../../server/dispatch/hub.js";
import { questionOf } from "../../web/src/dispatch/lib/question.ts";

// /api/state and the `session` SSE event both go through publicSession; the timeline history
// is served only by GET /api/timeline and must stay out of both.
function fakeHub(sessions) {
  const events = [];
  const hub = Object.assign(Object.create(Hub.prototype), {
    live: new Map(),
    store: { data: { sessions: Object.fromEntries(sessions.map(s => [s.id, s])), settings: {}, tasks: {} }, save() {}, addDaily() {} },
  });
  hub.emit = (ev, d) => { events.push([ev, d]); return true; };
  return { hub, events };
}

const session = (over = {}) => ({ id: "a", name: "s", status: "idle", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, turns: 0, updatedAt: 0, ...over });

test("publicSession: leaves out the state history it records", () => {
  const s = session({ history: [[1, "working"]] });
  const { hub } = fakeHub([s]);
  const pub = hub.publicSession(s);
  assert.equal("history" in pub, false);
  assert.ok(s.history.length >= 1, "history is still kept on the stored session");
});

test("session event: payload carries no history", () => {
  const s = session();
  const { hub, events } = fakeHub([s]);
  hub.mark(s, { status: "running" });
  const sent = events.filter(([ev]) => ev === "session");
  assert.ok(sent.length >= 1);
  for (const [, d] of sent) assert.equal("history" in d, false);
  assert.ok(hub.timeline().sessions.a.length >= 1, "history is served by the timeline instead");
});

test("an idle lead follows working teammate transitions without a person alert", () => {
  const lead = session({ id: "lead", canSpawn: true, status: "running" });
  const first = session({ id: "first", parent: lead.id, name: "Jae", status: "running" });
  const second = session({ id: "second", parent: lead.id, name: "Bo" });
  const { hub, events } = fakeHub([lead, first, second]);
  const sentLead = () => events.filter(([ev, data]) => ev === "session" && data.id === lead.id).at(-1)?.[1];

  hub.rt(lead.id).lastText = "다음:\n- 결과가 올라오면 다시 확인할까요?";
  hub.touch(lead, { status: "idle" });
  assert.equal(sentLead().state, "waiting-teammate");
  assert.equal(sentLead().waitingTeammate, "Jae");
  assert.equal(sentLead().attention, null);
  assert.equal(lead.asksUser, false);

  hub.touch(second, { status: "starting" });
  assert.equal(sentLead().state, "waiting-teammate");
  assert.equal(sentLead().waitingTeammate, null);
  hub.touch(first, { status: "idle" });
  assert.equal(sentLead().waitingTeammate, "Bo");
  hub.touch(second, { status: "done" });
  assert.equal(sentLead().state, "resting");
  assert.deepEqual(lead.history.map(([, state]) => state), ["waiting-teammate", "resting"]);
});

test("a lead's explicit question or permission prompt takes priority over teammate waiting", () => {
  const lead = session({ id: "lead", canSpawn: true, status: "running" });
  const child = session({ id: "child", parent: lead.id, status: "running" });
  const { hub } = fakeHub([lead, child]);
  const rt = hub.rt(lead.id);
  rt.lastText = "질문 1/2: 어느 쪽으로 갈까요?\n1. A안\n2. B안";
  hub.touch(lead, { status: "idle" });
  assert.equal(hub.publicSession(lead).state, "waiting");
  assert.match(hub.publicSession(lead).attention.reason, /어느 쪽으로 갈까요\?/);

  hub.touch(lead, { status: "running" });
  for (const tool of ["Bash", "AskUserQuestion"]) {
    rt.perms.set("request", { requestId: "request", tool });
    hub.touch(lead, { status: "waiting" });
    const current = hub.publicSession(lead);
    assert.equal(current.state, "waiting");
    assert.equal(current.pending[0].tool, tool);
    assert.equal(current.attention.reason, tool === "AskUserQuestion" ? "답을 기다려요" : "권한 승인을 기다려요");
    rt.perms.clear();
  }
});

for (const { name, text, expected } of [
  {
    name: "a next-step question with numbered choices waits for a person",
    text: "다음 단계: 어느 환경에서 빌드할까요?\n1. 격리 환경\n2. 개발 환경",
    expected: {
      state: "waiting",
      ask: "다음 단계: 어느 환경에서 빌드할까요?",
      question: { summary: "다음 단계: 어느 환경에서 빌드할까요?", options: ["격리 환경", "개발 환경"] },
    },
  },
  {
    name: "a Markdown status heading with a question in its task list waits for the teammate",
    text: "## 남은 작업\n- 테스트 결과가 같은지 확인할까요?",
    expected: { state: "waiting-teammate", ask: null, question: null },
  },
]) {
  test(name, () => {
    const lead = session({ id: "lead", canSpawn: true, status: "running" });
    const child = session({ id: "child", parent: lead.id, status: "running" });
    const { hub } = fakeHub([lead, child]);
    hub.rt(lead.id).lastText = text;
    hub.touch(lead, { status: "idle" });

    const { state, ask } = hub.publicSession(lead);
    assert.deepEqual({ state, ask, question: questionOf(text) }, expected);
  });
}

test("setSessionTask: one line of at most 80 characters on the session; empty clears it (#912)", () => {
  const s = session();
  const { hub, events } = fakeHub([s]);
  hub.setSessionTask("a", "  로그인\n버튼 정리 " + "x".repeat(100));
  assert.equal(s.task.length, 80);
  assert.ok(s.task.startsWith("로그인 버튼 정리 x"));
  assert.equal(events.filter(([ev]) => ev === "session").at(-1)[1].task, s.task, "the session event carries it");
  hub.setSessionTask("a", "");
  assert.equal(s.task, null);
  assert.throws(() => hub.setSessionTask("nope", "x"), /세션이 없어요/);
});

test("an explicitly addressed final question waits on the named teammate and queues one delivery", () => {
  const lead = session({ id: "lead", name: "Jae", canSpawn: true, status: "running" });
  const child = session({ id: "child", name: "Bo", parent: lead.id, status: "running" });
  const { hub } = fakeHub([lead, child]);
  hub.rt(lead.id).lastText = "**@Bo**, 어느 경로로 할까요?\n1. 로컬\n2. 원격";
  hub.touch(lead, { status: "idle" });

  const waiting = hub.publicSession(lead);
  assert.equal(waiting.state, "waiting-teammate");
  assert.equal(waiting.waitingTeammate, "Bo");
  assert.equal(waiting.ask, null);
  assert.equal(waiting.attention, null);
  assert.equal(lead.asksUser, false);

  hub.endTurn(lead);
  hub.endTurn(lead);
  const inbox = hub.rt(child.id).leadInbox;
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].text, /\[Jae .*질문\][\s\S]*어느 경로로 할까요\?/);

  const sent = [];
  hub.pausedFor = () => false;
  hub.runBlock = () => null;
  hub.send = (id, text, { onDelivery }) => { sent.push([id, text]); onDelivery(true); };
  hub.touch(child, { status: "idle" });
  hub.endTurn(child);
  assert.deepEqual(sent.map(([id]) => id), ["child"]);
  assert.equal(inbox.length, 0);
  assert.equal(hub.publicSession(lead).waitingTeammate, "Bo");

  hub.touch(lead, { status: "running" });
  assert.equal(hub.publicSession(lead).waitingTeammate, null);
});

test("a teammate question to its own lead uses the existing report queue once", () => {
  const lead = session({ id: "lead", name: "Jae", canSpawn: true, status: "running" });
  const child = session({ id: "child", name: "Bo", parent: lead.id, status: "running" });
  const { hub } = fakeHub([lead, child]);
  hub.rt(child.id).lastText = "Jae님, 어느 쪽으로 할까요?";
  hub.touch(child, { status: "idle" });
  hub.endTurn(child);
  assert.equal(hub.publicSession(child).waitingTeammate, "Jae");
  assert.equal(hub.rt(child.id).pendingReports.length, 1);
  assert.equal(hub.rt(lead.id).leadInbox.length, 0);
});

const projectPeers = [
  session({ id: "first", name: "Bo", folder: "project" }),
  session({ id: "second", name: "Jae", folder: "project" }),
];

for (const [question, recipient, peers = projectPeers] of [
  ["@Bo: 경로: 어느 쪽으로 할까요?", "Bo"],
  ["@Bo 어느 쪽으로 할까요?", "Bo"],
  ["Bo: 어느 쪽으로 할까요?", "Bo"],
  ["Bo님, 어느 쪽으로 할까요?", "Bo"],
  ["@Bo, 이 작업을 @Jae에게 맡길까요?", "Bo"],
  ["@Bo 이 작업을 @Jae에게 맡길까요?", "Bo"],
  ["Bo님, 이 작업을 @Jae에게 맡길까요?", "Bo"],
  ["@Bo, @Jae에게 넘기자는 뜻: 이대로 할까요?", "Bo"],
  ["@Bo, @Jae에게: 이대로 할까요?", "Bo"],
  ["@Bo, 담당: 이 작업을 @Jae에게 맡길까요?", "Bo"],
  ["@Bo: 이 작업을 @Jae에게 맡길까요?", "Bo"],
  ["@Bo: @Jae에게 맡길까요?", "Bo"],
  ["@Bo, 이 작업을 @Jae님에게 맡길까요?", "Bo"],
  ["@Bo, 이 작업을 @Jae에게 넘기고 @Unknown 쪽과도 확인할까요?", "Bo"],
  ["@Bo： 이 작업은 @Jae 담당으로 정할까요?", "Bo"],
  ["@Bo, @Jae, 어느 쪽으로 할까요?", null],
  ["@Bo + @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo 와 @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo 그리고 @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo 혹은 @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo as well as @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo， 그리고 @Jae： 어느 쪽으로 할까요?", null],
  ["@Bo ; @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo 혹은 Jae님: 어느 쪽으로 할까요?", null],
  ["@Bo 그리고 Jae: 어느 쪽으로 할까요?", null],
  ["@Bo: @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo 혹은 @Unknown: 어느 쪽으로 할까요?", null],
  ["@Bo @Jae: 어느 쪽으로 할까요?", null],
  ["@Bo, @Jae 어느 쪽으로 할까요?", null],
  ["@Bo, @Jae?", null],
  ["@Bo, @Unknown 어느 쪽으로 할까요?", null],
  ["@Bo@Jae: 어느 쪽으로 할까요?", null],
  ["@Bo, Jae님: 어느 쪽으로 할까요?", null],
  ["@Bo + Jae님: 어느 쪽으로 할까요?", null],
  ["@Bo 또는 Jae: 어느 쪽으로 할까요?", null],
  ["Bo님, @Jae: 어느 쪽으로 할까요?", null],
  ["어느 쪽으로 할까요?", null],
  ["@Unknown, 어느 쪽으로 할까요?", null],
  ["Bo의 작업부터 확인할까요?", null],
  ["@Bo, 어느 쪽으로 할까요?", null, [{ ...projectPeers[0], status: "done" }]],
  ["@Bo, 어느 쪽으로 할까요?", null, [projectPeers[0], { ...projectPeers[1], name: "Bo" }]],
  ["@Bo, 어느 쪽으로 할까요?", null, [{ ...projectPeers[0], folder: "other" }]],
]) {
  test(`question recipient: ${recipient ?? "person"} for ${question}`, () => {
    const sender = session({ id: "sender", status: "running", folder: "project" });
    const { hub } = fakeHub([sender, ...peers.map(peer => ({ ...peer }))]);
    hub.rt(sender.id).lastText = question;
    hub.touch(sender, { status: "idle" });

    const result = hub.publicSession(sender);
    assert.equal(result.state, recipient ? "waiting-teammate" : "waiting");
    assert.equal(result.waitingTeammate, recipient);
    assert.equal(result.ask, recipient ? null : question);
    assert.equal(sender.asksUser, !recipient);
    assert.equal(result.attention?.reason ?? null, recipient ? null : `답을 기다려요: ${question}`);
  });
}
