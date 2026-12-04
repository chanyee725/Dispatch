import { randomUUID } from "node:crypto";
import { clip, sameCommitSha, uniqueCommitSha } from "./hub-util.js";
import { redact } from "./redact.js";

const MAX_BATCH_TEXT = 32_000;
const IDLE_REPORT_WINDOW_MS = 500;

function waitsForIdleBatch(item, sender) {
  return item.source === "report" && !item.review && !item.resolvedReview && !item.tellsLong && sender?.role !== "review";
}

function leadMessageId(id = randomUUID()) {
  if (typeof id !== "string" || !/^[\w.-]{1,128}$/.test(id)) {
    throw Object.assign(new Error("messageId가 올바르지 않아요"), { status: 400 });
  }
  return id;
}

function activeLeadAnswer(lead, inbox) {
  const index = inbox?.findIndex(item => item.answerTurn !== undefined) ?? -1;
  if (index < 0) return;
  const answer = inbox[index];
  if (lead.asksUser ? answer.answerTurn === lead.turns : answer.retryAnswer) return answer;
  inbox.splice(index, 1);
}

// All queued text and delivery receipts stay in memory.
export class HubLeadInbox {
  /** @this {import("./hub-util.js").HubThis} */
  messageSession(id, text, { images = null, messageId } = {}) {
    const lead = this.get(id);
    const runtime = this.live.get(id);
    const accepted = runtime?.acceptedLeadInstructions?.get(messageId);
    const recoveringAnswer = runtime?.leadInbox.find(item => item.retryAnswer);
    const answer = lead?.status === "idle" && !!lead.asksUser && !!lead.ask;
    // A per-turn CLI can publish its final question just before its process exits.
    const closingTurn = answer && lead.provider !== "claude" && runtime?.proc;
    if (!lead || (!lead.canSpawn && !closingTurn && !accepted && !recoveringAnswer)) {
      this.send(id, text, { images });
      return { ok: true };
    }
    if (lead._killed || lead.status === "done") throw Object.assign(new Error("끝난 세션이에요"), { status: 400 });
    if (images?.length && lead.provider !== "claude") throw Object.assign(new Error("이미지는 Claude 세션에만 보낼 수 있어요"), { status: 400 });
    const r = this.rt(id);
    const key = leadMessageId(messageId);
    if (accepted) {
      if (recoveringAnswer?.receipt === accepted && !recoveringAnswer.dispatching) {
        r.leadInboxResume = true;
        this.drainLeadInbox(lead);
      }
      return { ok: true, ...accepted, duplicate: true };
    }
    // A fresh instruction explicitly resumes a cancelled or failed turn. Give the oldest accepted item
    // the turn even if the inbox is full, so a full inbox can still be resumed.
    const resume = r.leadInboxHeld || answer || lead.status === "error";
    if (answer) {
      // Reserve one answer for the active question, independently of the ordinary inbox.
      if (activeLeadAnswer(lead, r.leadInbox)) {
        throw Object.assign(new Error("이 질문에 보낼 답이 이미 대기 중이에요"), { status: 409 });
      }
    } else {
      this.checkLeadInboxSpace(lead, { resume });
    }
    const receipt = { delivered: false };
    const item = { text, images, receipt, order: ++this.leadReportSeq, source: "operator", answerTurn: answer ? lead.turns : undefined };
    r.leadInbox.push(item);
    (r.acceptedLeadInstructions ||= new Map()).set(key, receipt);
    if (resume) r.leadInboxResume = true;
    this.emit("session", this.publicSession(lead));
    this.drainLeadInbox(lead);
    return { ok: true, ...receipt };
  }

  /** @this {import("./hub-util.js").HubThis} */
  messageLead(id, text, messageId) {
    const sender = this.get(id);
    if (!sender) throw Object.assign(new Error("세션이 없어요"), { status: 404 });
    if (sender._killed || sender.status === "done") throw Object.assign(new Error("끝난 세션이에요"), { status: 400 });
    if (!String(text).trim()) throw Object.assign(new Error("보낼 내용이 없어요"), { status: 400 });
    const key = leadMessageId(messageId);
    const out = this.rt(id);
    const accepted = out.acceptedLeadMessages?.get(key);
    if (accepted) return { ok: true, ...accepted, duplicate: true };
    const lead = sender.parent && this.get(sender.parent);
    if (!lead || lead.status === "done") throw Object.assign(new Error("연결된 관리자가 없어요"), { status: 400 });
    this.checkLeadInboxSpace(lead);
    const heading = `[${sender.name}(${sender.roleName}) 메시지${sender.branch ? ` · ${sender.branch}` : ""}]`;
    const receipt = { delivered: false };
    (out.acceptedLeadMessages ||= new Map()).set(key, receipt);
    this.queueLeadReport(sender, `${heading}\n${clip(redact(String(text)), 4000)}`, { board: false, receipt });
    return { ok: true, ...receipt };
  }

  /** @this {import("./hub-util.js").HubThis} */
  checkLeadInboxSpace(lead, { resume = false } = {}) {
    const limit = this.team().maxLeadInbox;
    const waiting = this.leadInboxSize(lead);
    if (waiting < limit) return;
    if (resume) this.drainLeadInbox(lead, { resume });
    throw Object.assign(new Error("관리자 메시지 대기열이 가득 찼어요. 자리가 생기면 같은 messageId로 다시 보내세요."), {
      status: 429, code: "lead_inbox_full", waiting, limit,
    });
  }

  /** @this {import("./hub-util.js").HubThis} */
  queueLeadReport(sender, text, { board = true, tellsLong = false, receipt, review, question = false } = {}) {
    // Interruption handoffs and lifecycle notices carry instructions of their own.
    const notice = !board || text.startsWith(`[${sender.name}(${sender.roleName}) 중단`);
    const source = receipt ? "teammate" : question ? "question" : notice ? "notice" : "report";
    const item = {
      sender: sender.id, source, text: redact(text), board, tellsLong, receipt, review, order: ++this.leadReportSeq,
    };
    this.rt(sender.id).pendingReports.push(item);
    const lead = sender.parent && this.get(sender.parent);
    if (!lead || lead.status === "done") return;
    this.emit("session", this.publicSession(lead));
    this.drainLeadInbox(lead, { idleReport: waitsForIdleBatch(item, sender) ? item : undefined });
  }

  /** @this {import("./hub-util.js").HubThis} */
  queueSessionQuestion(sender, recipient, text) {
    const heading = `[${sender.name} 세션 질문]`;
    this.cancelAutoRemove(recipient.id);
    this.rt(recipient.id).leadInbox.push({
      source: "question", text: `${heading}\n${clip(redact(text), 2500)}`, order: ++this.leadReportSeq,
    });
    if (recipient.canSpawn) this.emit("session", this.publicSession(recipient));
    this.drainLeadInbox(recipient);
  }

  /** @this {import("./hub-util.js").HubThis} */
  resolveQueuedReviews(lead, task, commits) {
    const reviewed = new Map();
    for (const sender of this.sessions) {
      for (const item of this.live.get(sender.id)?.pendingReports ?? []) {
        if (item.review?.taskId !== task.id) continue;
        const sha = item.review.commit;
        if (!reviewed.has(sha)) reviewed.set(sha, []);
        // Reports still with the old lead can make an abbreviation ambiguous too.
        if (sender.parent === lead.id) reviewed.get(sha).push(item);
      }
    }
    const candidates = [...commits, ...reviewed.keys(), ...this.taskCommits(task)];
    for (const [sha, items] of reviewed) {
      // A queued abbreviation can also refer to the current candidate.
      if (!items.length || sameCommitSha(sha, task.commit)) continue;
      for (const requested of commits) {
        if (!sameCommitSha(sha, requested)) continue;
        const shortest = sha.length < requested.length ? sha : requested;
        const commit = uniqueCommitSha(candidates, shortest);
        if (!commit) continue;
        for (const item of items) {
          item.resolvedReview = `[Dispatch] ${commit} 후보의 리뷰 지적은 해결됐어요. 이 지적으로 작업 카드를 다시 열지 마세요.`
            + (item.review.longNote ? `\n\n${item.review.longNote}` : "");
        }
        break;
      }
    }
  }

  /** @this {import("./hub-util.js").HubThis} */
  *leadInboxQueues(lead) {
    const own = this.live.get(lead.id)?.leadInbox;
    if (own?.length) yield own;
    for (const sender of this.sessions) {
      if (sender.parent !== lead.id) continue;
      const reports = this.live.get(sender.id)?.pendingReports;
      if (reports?.length) yield reports;
    }
  }

  /** @this {import("./hub-util.js").HubThis} */
  leadInboxSize(lead) {
    if (lead.status === "done") return 0;
    let waiting = 0;
    const own = this.live.get(lead.id)?.leadInbox;
    for (const queue of this.leadInboxQueues(lead)) {
      waiting += queue === own ? queue.filter(item => item.answerTurn === undefined).length : queue.length;
    }
    return Math.min(waiting, this.team().maxLeadInbox);
  }

  /** @this {import("./hub-util.js").HubThis} */
  collectLeadBatch(lead, answer, own, idleReportTimer) {
    if (answer) {
      if (answer.dispatching) return;
      return { entries: [{ item: answer, queue: own }], text: answer.text, images: answer.images };
    }

    const groups = [];
    const reports = new Map();
    for (const queue of this.leadInboxQueues(lead)) {
      for (const item of queue) {
        const entry = { item, queue };
        // Keep scoped findings, their resolutions, and length warnings even if a later
        // progress report arrived from the same teammate.
        if (item.source === "report" && !item.review && !item.resolvedReview && !item.tellsLong) {
          let group = reports.get(item.sender);
          if (!group) {
            group = { item, entries: [] };
            reports.set(item.sender, group);
            groups.push(group);
          }
          group.item = item;
          group.entries.push(entry);
        } else {
          groups.push({ item, entries: [entry] });
        }
      }
    }
    groups.sort((a, b) => Number(b.item.source === "operator") - Number(a.item.source === "operator")
      || a.item.order - b.item.order);

    const entries = [], parts = [];
    let length = 0, board = "";
    let boardReports = [];
    let images;
    for (const { item, entries: group } of groups) {
      // The latest report controls eligibility. Its delivery also consumes older reports in the group.
      if (idleReportTimer && item.idleReportTimer === idleReportTimer && waitsForIdleBatch(item, this.get(item.sender))) continue;
      if (group.some(({ item }) => item.dispatching)) break;
      // Keep image requests in their own turn so the text stays paired with its images
      // and the per-request attachment limit still applies.
      if (parts.length && item.images?.length) break;
      const part = item.resolvedReview ?? item.text;
      const nextLength = length + (parts.length ? 2 : 0) + part.length;
      const carriesBoard = item.board && !item.resolvedReview;
      const nextBoardReports = carriesBoard ? [...boardReports, item] : boardReports;
      const nextBoard = carriesBoard ? this.boardNote(lead.id, nextBoardReports) : board;
      // A single oversized input keeps its existing delivery contract. Never add another
      // entry to it, and leave whole overflow entries queued for the next available turn.
      if (parts.length && nextLength + nextBoard.length > MAX_BATCH_TEXT) break;
      length = nextLength;
      board = nextBoard;
      boardReports = nextBoardReports;
      parts.push(part);
      for (const entry of group) entries.push(entry);
      if (item.images?.length) {
        images = item.images;
        break;
      }
    }
    if (!entries.length) return;
    return { entries, text: parts.join("\n\n") + board, images };
  }

  /** @this {import("./hub-util.js").HubThis} */
  drainLeadInbox(lead, { resume = false, idleReport } = {}) {
    let r = this.live.get(lead.id);
    resume ||= r?.leadInboxResume;
    if (this.stopping || this.get(lead.id) !== lead || lead._killed ||
        (lead.status !== "idle" && !(resume && lead.status === "error")) ||
        (!resume && (lead.asksUser || r?.leadInboxHeld)) || r?.perms.size || r?.drainingLeadInbox ||
        (r?.proc && lead.provider !== "claude")) return;
    const own = r?.leadInbox;
    const answer = activeLeadAnswer(lead, own);
    // Resuming a held inbox cannot use a report or instruction as the user's answer.
    if (lead.asksUser && !answer) return;
    if (this.pausedFor(lead) || this.holdTeam?.(lead.id) || this.runBlock(lead)) return;
    if (!answer && idleReport) {
      const queued = this.leadInboxSize(lead);
      const full = queued >= this.team().maxLeadInbox;
      if (full && r?.idleReportTimer) {
        // Give a full inbox its turn immediately so the window doesn't extend backpressure.
        clearTimeout(r.idleReportTimer);
        r.idleReportTimer = null;
      } else if (!full && queued === 1 && !r?.idleReportTimer && this.sessions.some(s =>
        s.parent === lead.id && s.id !== idleReport.sender && (s.status === "running" || s.status === "starting"))) {
        const runtime = r ??= this.rt(lead.id);
        // The first idle report starts one fixed window. Busy and held inboxes drain as before.
        runtime.idleReportTimer = setTimeout(() => {
          runtime.idleReportTimer = null;
          this.drainLeadInbox(lead);
        }, IDLE_REPORT_WINDOW_MS);
        runtime.idleReportTimer.unref();
      }
      // Only reports received while the idle inbox can drain join this window.
      if (r?.idleReportTimer) idleReport.idleReportTimer = r.idleReportTimer;
    }
    const batch = this.collectLeadBatch(lead, answer, own, r?.idleReportTimer);
    if (!batch) return;
    // The replacement's handoff runs first. Keep the item in the queue that moves to the successor.
    if (this.replaceDue(lead) && this.replaceSession(lead)) return;
    // An idle lead restored from disk has no runtime until its first delivery.
    r ??= this.rt(lead.id);
    const { entries, text, images } = batch;
    const setDispatching = dispatching => {
      r.drainingLeadInbox = dispatching;
      for (const { item } of entries) item.dispatching = dispatching;
    };
    setDispatching(true);
    const wasHeld = r.leadInboxHeld;
    r.leadInboxHeld = r.leadInboxResume = false;
    try {
      this.send(lead.id, text, {
        images,
        onDelivery: delivered => {
          setDispatching(false);
          if (!delivered) {
            // A failed launch clears asksUser, but the accepted answer still owns the next turn.
            if (answer) answer.retryAnswer = true;
            r.leadInboxHeld = true;
            r.leadInboxResume = false;
          }
          // Cleanup checks look for pending reports, so remove the whole batch before
          // applying delivery effects to any teammate.
          if (delivered) {
            for (const { item, queue } of entries) {
              // A teammate can be replaced while this delivery is awaiting confirmation.
              const currentQueue = this.live.get(item.sender)?.pendingReports ?? queue;
              const index = currentQueue.indexOf(item);
              if (index >= 0) currentQueue.splice(index, 1);
            }
          }
          const parents = new Set();
          for (const { item } of entries) {
            const sender = item.sender && this.get(item.sender);
            if (delivered) this.finishLeadDelivery(item, sender);
            if (sender?.parent && sender.parent !== lead.id) parents.add(this.get(sender.parent));
          }
          if (this.get(lead.id) === lead) this.emit("session", this.publicSession(lead));
          for (const parent of parents) this.refreshParentInboxes(parent);
        },
      });
    } catch {
      setDispatching(false);
      r.leadInboxHeld = wasHeld;
      r.leadInboxResume = resume;
    }
  }

  /** @this {import("./hub-util.js").HubThis} */
  finishLeadDelivery(item, sender) {
    if (item.receipt) item.receipt.delivered = true;
    if (!sender) return;
    // The length guard may replace a teammate on its next turn after its lead has heard the warning.
    if (item.tellsLong && sender.longRun) {
      sender.longRun.told = true;
      this.store.save();
    }
    if (item.board) this.armAutoRemove(sender);
  }
}
