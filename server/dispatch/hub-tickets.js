import { randomUUID } from "node:crypto";
import { redact } from "./redact.js";
import { leadSettings, parkRevisions, parkText, restartBrief, waitingReason } from "./park-ticket.js";
import { STALL_MS, isOpenStatus, clip, sameCommitSha, uniqueCommitSha } from "./hub-util.js";

const REVIEW_HEADING = /^(?:([0-9a-f]{7,40}) — must-fix 있음|PR #[1-9]\d* `([0-9a-f]{7,40})` — \*\*must-fix 있음\*\*)[ \t\r]*$/i;

const REVIEW_RESULT_HEADING = /^`([0-9a-f]{7,40})` — \*\*must-fix 있음\*\* · (.+?) · (?:shared\/web 타입 검사 각각 `exit \d+`\. )?(\[[^\]\r\n]+\]\([^\s()]+\)|https:\/\/\S+)[ \t\r]*$/i;
const REVIEW_CHECK_COUNTS = /^(`?)ℹ pass \d+\1[ \t]*[,/·][ \t]*(`?)ℹ fail \d+\2$/;
const REVIEW_COMMENT_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*#(?:issuecomment-|discussion_r|pullrequestreview-)\d+$/;

function reviewedSha(text) {
  const first = text.trimStart().split("\n", 1)[0];
  const heading = REVIEW_HEADING.exec(first);
  if (heading) return heading[1] ?? heading[2];

  const result = REVIEW_RESULT_HEADING.exec(first);
  if (!result) return null;
  const [, sha, summary, link] = result;
  const counts = summary.replace(/^`([^`]+)`$/, "$1");
  const url = /^\[[^\]]+\]\(([^()]+)\)$/.exec(link)?.[1] ?? link;
  return REVIEW_CHECK_COUNTS.test(counts) && REVIEW_COMMENT_URL.test(url) ? sha : null;
}

const ticketError = (status, message) => Object.assign(new Error(message), { status });

function publicTicket(ticket) {
  const { commonPrompt, settings, parkingSessionIds, ...view } = ticket;
  return view;
}

function sessionTree(sessions, root) {
  const ids = new Set([root]);
  // Include descendants of a removed lead as well as a still-live team.
  const team = [];
  for (const id of ids) {
    const session = sessions.find(s => s.id === id);
    if (session) team.push(session);
    for (const child of sessions) if (child.parent === id) ids.add(child.id);
  }
  return team;
}

// Board parking, usage-limit tickets and the team watchdog.
// Mixed into Hub.prototype by hub.js, so `this` is the Hub.
export class HubTickets {
  // Watchdog: retry undelivered reports, flag teammates no lead hears and teams idle for a long time.
  /* ---------------- Tickets ---------------- */

  get tickets() {
    const cut = Date.now() - 3 * 86400_000;
    return Object.values(this.store.data.tickets ||= {})
      .filter(t => t.status === "open" || (t.status !== "parking" && t.updatedAt > cut))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(t => t.kind === "parked" ? publicTicket(t) : t);
  }

  forgetParkLead(id) {
    const saved = this.store.data.parkLeads;
    if (saved?.[id] && !this.tasks.some(t => t.lead === id && t.stage !== "done")) delete saved[id];
  }

  async flushParkState() {
    try { await this.store.flush(); }
    catch { throw ticketError(503, "티켓 상태를 저장하지 못했어요. 다시 시도해 주세요"); }
  }

  isTeamParking(...ids) {
    return [...this.parkingTeams.values()].some(team => ids.some(id => team.has(id)));
  }

  assertTeamNotParking(...ids) {
    if (this.isTeamParking(...ids)) throw ticketError(409, "팀을 보류하고 있어요. 다시 시도해 주세요");
  }

  async parkTask(id, input = {}) {
    const existing = Object.values(this.store.data.tickets || {}).find(t => t.kind === "parked" && t.sourceTaskId === id);
    const task = this.store.data.tasks?.[id];
    this.assertTaskNotResuming(id);
    if (!existing && task?.id !== id) throw ticketError(404, "작업이 없어요");
    if (input.lead !== undefined && (!input.lead || input.lead !== (existing ?? task).lead)) {
      throw ticketError(409, "현재 작업 관리자만 보류할 수 있어요");
    }
    const reason = waitingReason(input.reason, "보류 사유");
    if (this.parkWrites.has(id)) return this.parkWrites.get(id);
    if (existing) return this.finishPark(existing);
    const run = this.saveParkedTask(task, { ...input, reason });
    this.parkWrites.set(id, run);
    try { return await run; } finally { this.parkWrites.delete(id); }
  }

  async saveParkedTask(task, { reason, commonPrompt, revisions = [] }) {
    const id = task.id;
    if (commonPrompt !== undefined && (typeof commonPrompt !== "string" || commonPrompt.length > 32_000)) {
      throw ticketError(400, "원래 작업 지시는 32,000자 이내로 적어 주세요");
    }
    const data = this.store.data;
    const tickets = (data.tickets ||= {});
    if (task.stage === "done") throw ticketError(409, "완료한 작업은 보류할 수 없어요");
    const lead = task.lead && this.get(task.lead);
    if (lead && !lead.canSpawn) throw ticketError(409, "작업에 관리자 세션을 연결해 주세요");
    const archived = data.parkLeads?.[task.lead];
    const team = task.lead ? sessionTree(this.sessions, task.lead) : [];
    const candidate = { ...task };
    const prior = tickets[task.sourceTicketId]?.revisions ?? [];
    const savedRevisions = await parkRevisions(this.root, [...team, ...(archived ? [archived] : [])],
      this.taskCommits(task), revisions);
    const allRevisions = [...new Map([...prior, ...savedRevisions].map(r => [JSON.stringify(r), r])).values()];
    const currentTeam = task.lead ? sessionTree(this.sessions, task.lead) : [];
    if (data.tasks[id] !== task || (task.lead && this.get(task.lead)) !== lead ||
        ["lead", "updatedAt", "stage", "title", "note", "commit"].some(key => task[key] !== candidate[key]) ||
        team.length !== currentTeam.length || team.some(s => !currentTeam.includes(s))) {
      throw ticketError(409, "작업이나 팀이 바뀌었어요. 다시 시도해 주세요");
    }

    const now = Date.now();
    const ticket = {
      id: randomUUID(), kind: "parked", sourceTaskId: id, lead: task.lead,
      folder: task.folder ?? lead?.folder ?? archived?.folder ?? null, lane: task.lane,
      title: parkText(task.title), commonPrompt: parkText(lead?.commonPrompt || archived?.commonPrompt || commonPrompt),
      revisions: allRevisions, note: parkText(task.note), reason,
      settings: archived?.settings ?? leadSettings(lead), status: "parking", createdAt: now, updatedAt: now,
      parkingSessionIds: team.map(member => member.id),
    };
    // A create can be waiting on profiles or worktrees before its first session is visible.
    const teamIds = new Set([task.lead, ...ticket.parkingSessionIds].filter(Boolean));
    this.assertTeamNotParking(...teamIds);
    if ([...this.pendingTeamStarts.values()].some(parent => teamIds.has(parent))) {
      throw ticketError(409, "팀원 세션을 시작하고 있어요. 다시 시도해 주세요");
    }
    this.parkingTeams.set(ticket.id, teamIds);
    try {
      tickets[ticket.id] = ticket;
      // Commit the park intent before stopping anything. A restart can finish the committed park.
      try { await this.flushParkState(); }
      catch (error) { delete tickets[ticket.id]; throw error; }
      return await this.finishPark(ticket);
    } finally {
      this.parkingTeams.delete(ticket.id);
    }
  }

  async finishPark(ticket) {
    const parked = ticket.status !== "parking" || this.completePark(ticket);
    await this.flushParkState();
    if (!parked) throw ticketError(409, "팀이 바뀌었어요. 다시 시도해 주세요");
    return publicTicket(ticket);
  }

  completePark(ticket) {
    const team = ticket.lead ? sessionTree(this.sessions, ticket.lead) : [];
    const recorded = ticket.parkingSessionIds;
    // The same team must still be present after the write, including when recovering a saved intent.
    if (!Array.isArray(recorded) || team.length !== recorded.length || team.some(member => !recorded.includes(member.id))) {
      delete this.store.data.tickets[ticket.id];
      this.store.save();
      return false;
    }
    delete this.store.data.tasks?.[ticket.sourceTaskId];
    // Git can remove ignored files even if a prior status check found no changes.
    for (const member of team.reverse()) this.remove(member.id, { parked: true, keepWorktree: true, preserveUsageTickets: true });
    this.forgetParkLead(ticket.lead);
    ticket.status = "open";
    this.store.save();
    this.emit("tasks", this.tasks);
    this.emit("tickets", this.tickets);
    return true;
  }

  async restartParkedTicket(id) {
    const ticket = this.store.data.tickets?.[id];
    if (ticket?.id !== id || ticket.kind !== "parked") throw ticketError(404, "보류 티켓이 없어요");
    if (ticket.status === "parking") throw ticketError(409, "작업을 보류하고 있어요");
    if (this.parkResumes.has(id)) return this.parkResumes.get(id);
    if (ticket.status === "resumed") {
      return { ticket: publicTicket(ticket), leadId: ticket.resumedLeadId, taskId: ticket.resumedTaskId };
    }
    const run = this.launchParkedTicket(ticket);
    this.parkResumes.set(id, run);
    try { return await run; } finally { this.parkResumes.delete(id); }
  }

  async launchParkedTicket(ticket) {
    const { worktree, ...item } = ticket.settings;
    // The original instruction is kept separately from the generated handoff, so each park starts fresh.
    const taskId = randomUUID();
    let settle;
    const started = new Promise(resolve => { settle = resolve; });
    const updatedAt = ticket.updatedAt;
    const failed = () => ticketError(503, "새 관리자 세션을 시작하지 못했어요. 티켓을 다시 시작할 수 있어요");
    const rollback = lead => {
      delete this.store.data.tasks[taskId];
      Object.assign(ticket, { status: "open", updatedAt });
      delete ticket.resumedLeadId;
      delete ticket.resumedTaskId;
      if (this.get(lead.id) === lead) this.remove(lead.id, { strict: true, preserveUsageTickets: true });
    };
    const reserve = async lead => {
      const now = Date.now();
      (this.store.data.tasks ||= {})[taskId] = {
        id: taskId, lead: lead.id, folder: lead.folder, title: ticket.title, stage: "plan",
        createdAt: now, updatedAt: now, stageAt: now, stages: [{ stage: "plan", at: now }],
        owner: null, etaAt: null, note: ticket.note, lane: ticket.lane, sourceTicketId: ticket.id,
      };
      Object.assign(ticket, { status: "resumed", updatedAt: now, resumedLeadId: lead.id, resumedTaskId: taskId });
      // Commit the lead and its card together before the CLI can accept work.
      try { await this.flushParkState(); }
      catch (error) { rollback(lead); throw error; }
    };
    const acknowledge = (lead, ok) => settle(ok && this.get(lead.id) === lead && !lead._killed && lead.canSpawn);

    const [made] = await this.create({
      items: [item], commonPrompt: restartBrief(ticket, taskId), folder: ticket.folder, worktree: worktree ?? true,
    }, { id: ticket.id, commonPrompt: ticket.commonPrompt, reserve, acknowledge }).catch(error => {
      if ([400, 409, 503].includes(error.status)) throw error;
      throw failed();
    });
    const lead = this.get(made.id);
    const timeout = setTimeout(() => settle(false), 30_000);
    try {
      if (!await started || !lead || this.get(made.id) !== lead || lead._killed) {
        rollback(lead ?? made);
        await this.flushParkState();
        throw failed();
      }
      delete lead.pendingParkTicket;
      this.store.save();
      this.emit("tasks", this.tasks);
      this.emit("tickets", this.tickets);
      return { ticket: publicTicket(ticket), leadId: lead.id, taskId };
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Which guard window is over its threshold now, if any. */
  /** @this {import("./hub-util.js").HubThis} */
  limitHit() {
    const g = this.store.data.settings.guard;
    if (!g?.enabled) return null;
    const l = this.currentLimits();
    if (l.five != null && l.five >= g.five) return { key: `five:${l.fiveReset}`, reason: `5시간 한도 ${Math.round(l.five * 100)}%`, resetAt: l.fiveReset };
    if (l.seven != null && l.seven >= g.seven) return { key: `seven:${l.sevenReset}`, reason: `주간 한도 ${Math.round(l.seven * 100)}%`, resetAt: l.sevenReset };
    if (l.fable != null && l.fable >= (g.fable ?? g.seven)) return { key: `fable:${l.fableReset}`, reason: `Fable 주간 한도 ${Math.round(l.fable * 100)}%`, resetAt: l.fableReset };
    return null;
  }

  /**
   * At the guard threshold: save every unfinished board task (plus each lead's last word) as an
   * open ticket, once per limit window. After the reset, hand open tickets back to their leads.
   */
  /** @this {import("./hub-util.js").HubThis} */
  checkTickets(now = Date.now()) {
    const all = (this.store.data.tickets ||= {});
    const hit = this.limitHit();
    if (hit && this.store.data.ticketedFor !== hit.key) {
      this.store.data.ticketedFor = hit.key;
      const open = this.tasks.filter(t => t.stage !== "done" && this.get(t.lead)?.provider === "claude");
      const leads = new Set(open.map(t => t.lead).filter(Boolean));
      // A lead with running teammates but nothing on the board still gets one ticket.
      for (const s of this.sessions) if (s.canSpawn && this.sessions.some(c => c.parent === s.id && c.provider === "claude" && c.status === "running")) leads.add(s.id);
      for (const lead of leads) {
        const ls = this.get(lead);
        const items = open.filter(t => t.lead === lead);
        const id = randomUUID();
        all[id] = {
          id, lead, leadName: ls?.name ?? null, status: "open", reason: hit.reason, resetAt: hit.resetAt,
          createdAt: now, updatedAt: now,
          items: items.map(t => ({ title: t.title, stage: t.stage, owner: t.owner, note: t.note })),
          leadLast: clip(redact(this.rt(lead).lastText || ls?.last || ""), 1500),
          team: this.sessions.filter(c => c.parent === lead && c.status !== "done")
            .map(c => ({ name: c.name, status: c.status, branch: c.branch, last: clip(c.last || "", 200) })),
        };
      }
      this.store.save();
      this.emit("tickets", this.tickets);
      // Pause: interrupt every running turn so nothing keeps spending past the threshold.
      for (const s of this.sessions) {
        if (s.provider === "claude" && (s.status === "running" || s.status === "starting" || s.status === "waiting")) {
          this.push(s, { kind: "info", text: `사용량 한도(${hit.reason})로 일시정지 — 티켓으로 저장됨` });
          this.interrupt(s.id, { pause: true });
        }
      }
    }
    // While paused, a session that still runs (e.g. started before the hit was seen) is stopped too.
    if (hit) for (const s of this.sessions) if (s.provider === "claude" && s.status === "running" && !this.rt(s.id).pauseNoted) {
      this.rt(s.id).pauseNoted = true;
      this.interrupt(s.id, { pause: true });
    }
    if (!hit) for (const s of this.sessions) if (this.live.get(s.id)?.pauseNoted) this.rt(s.id).pauseNoted = false;
    // Reset passed and no limit is hit any more: resume.
    if (!hit) for (const t of Object.values(all)) {
      if (t.kind !== "parked" && t.status === "open" && t.resetAt && t.resetAt <= now) this.resumeTicket(t.id);
    }
  }

  /** Sends a ticket back to its lead as the next instruction and marks it resumed. */
  /** @this {import("./hub-util.js").HubThis} */
  resumeTicket(id) {
    const t = (this.store.data.tickets ||= {})[id];
    if (!t || t.kind === "parked" || t.status !== "open") return false;
    const lead = this.get(t.lead);
    const list = t.items.length
      ? t.items.map(i => `- ${i.title} (${i.stage}${i.owner ? `, ${i.owner}` : ""})${i.note ? `: ${i.note}` : ""}`).join("\n")
      : "(보드에 올린 작업 없음 — 아래 마지막 메모를 보고 이어 가라)";
    const team = t.team.length ? `\n\n[당시 팀원]\n${t.team.map(c => `- ${c.name} (${c.status}${c.branch ? `, ${c.branch}` : ""})${c.last ? `: ${c.last}` : ""}`).join("\n")}` : "";
    const note = this.ticketNote?.(t.lead) || "";
    const text = `[Dispatch 티켓 재개] ${t.reason}에서 멈췄던 작업이다. 한도가 초기화됐으니 이어서 진행하라. 브랜치·git log로 상태를 다시 확인하고, 팀원이 정리됐으면 필요한 만큼 다시 만들어라.\n\n[남은 작업]\n${list}${team}\n\n[멈출 때 내 마지막 메모]\n${t.leadLast || "(없음)"}${note ? `\n\n${note}` : ""}`;
    if (lead && lead.status !== "done") {
      try { this.send(lead.id, text, { force: true }); } catch { return false; }
    }
    t.status = lead && lead.status !== "done" ? "resumed" : "orphaned";
    t.updatedAt = Date.now();
    this.store.save();
    this.emit("tickets", this.tickets);
    return true;
  }

  /** @this {import("./hub-util.js").HubThis} */
  checkTeams(now = Date.now()) {
    this.checkTickets(now);
    const leads = this.sessions.filter(s => s.canSpawn && isOpenStatus(s.status));
    for (const s of this.sessions) {
      let stall = null;
      if (isOpenStatus(s.status) && !s.canSpawn && !s.parent && leads.length) {
        stall = { reason: "관리자에 연결되지 않아 보고가 전달되지 않아요", since: s.startedAt };
      } else if (isOpenStatus(s.status) && s.canSpawn) {
        const team = [s, ...this.sessions.filter(x => x.parent === s.id && isOpenStatus(x.status))];
        const last = Math.max(...team.map(x => x.updatedAt));
        if (team.length > 1 && team.every(x => x.status === "idle") && now - last > STALL_MS) {
          stall = { reason: `팀 전체가 ${Math.round((now - last) / 60000)}분째 대기 중이에요. 사용자 확인을 기다리는지, 멈춘 것인지 확인하세요.`, since: last };
        }
      }
      if ((s.stall?.reason ?? null) !== (stall?.reason ?? null)) this.mark(s, { stall });
      this.refreshStuck(s, now);
    }
    // A lead left idle past the length guard (the setting just turned on, a failed try): swap it now (#969).
    for (const s of this.sessions) {
      if (!s.parent && !this.live.get(s.id)?.leadInboxHeld && this.replaceDue(s) && this.replaceSession(s)) continue;
      if (s.status === "done" || (!s.canSpawn && !this.live.get(s.id)?.leadInbox.length)) continue;
      this.drainLeadInbox(s);
    }
    this.checkTaskStuck(now);
  }

  // A child's turn ended: hand its last answer to the lead, so a lead that went idle wakes up instead of
  // waiting to poll.
  /** @this {import("./hub-util.js").HubThis} */
  reportToParent(s) {
    const r = this.live.get(s.id);
    if (!r?.lastText) return;
    let report = `[${s.name}(${s.roleName}) 보고${s.branch ? ` · ${s.branch}` : ""}]\n${clip(redact(r.lastText), 2500)}`;
    const longNote = s.longNote;
    // Only a review with the standard SHA/verdict heading and one matching card can be scoped.
    const sha = s.role === "review" ? reviewedSha(r.lastText) : null;
    const cards = sha ? this.tasks.filter(t => t.lead === s.parent && t.stage !== "done" &&
      this.taskCommits(t).some(commit => sameCommitSha(commit, sha))) : [];
    let review;
    if (cards.length === 1) {
      const [card] = cards;
      const commit = uniqueCommitSha([sha, ...this.taskCommits(card)], sha);
      if (commit) review = { taskId: card.id, commit, longNote };
    }
    // The length-guard note rides with the report even if the finding is later resolved.
    if (longNote) { report += `\n\n${longNote}`; s.longNote = null; }
    r.lastText = null;
    const question = Boolean(s.questionRecipient && s.questionRecipient.id === s.parent);
    this.queueLeadReport(s, report, { tellsLong: Boolean(longNote), review, question });
  }
}
