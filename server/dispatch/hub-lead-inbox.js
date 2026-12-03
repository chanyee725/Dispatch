import { randomUUID } from "node:crypto";
import { clip, sameCommitSha, uniqueCommitSha } from "./hub-util.js";
import { redact } from "./redact.js";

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
    const item = { text, images, receipt, order: ++this.leadReportSeq, priority: false, answerTurn: answer ? lead.turns : undefined };
    r.leadInbox.push(item);
    (r.acceptedLeadInstructions ||= new Map()).set(key, receipt);
    if (resume) r.leadInboxResume = true;
    const session = this.publicSession(lead);
    item.priority = session.state === "waiting-teammate";
    this.emit("session", session);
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
  queueLeadReport(sender, text, { board = true, tellsLong = false, receipt, review } = {}) {
    this.rt(sender.id).pendingReports.push({
      sender: sender.id, text: redact(text), board, tellsLong, receipt, review, order: ++this.leadReportSeq,
    });
    const lead = sender.parent && this.get(sender.parent);
    if (!lead || lead.status === "done") return;
    this.emit("session", this.publicSession(lead));
    this.drainLeadInbox(lead);
  }

  /** @this {import("./hub-util.js").HubThis} */
  queueSessionQuestion(sender, recipient, text) {
    const heading = `[${sender.name} 세션 질문]`;
    this.cancelAutoRemove(recipient.id);
    this.rt(recipient.id).leadInbox.push({
      text: `${heading}\n${clip(redact(text), 2500)}`, order: ++this.leadReportSeq,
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
  drainLeadInbox(lead, { resume = false } = {}) {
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
    let queue;
    for (const pending of this.leadInboxQueues(lead)) {
      if (!queue || pending[0].order < queue[0].order) queue = pending;
    }
    let item = queue?.[0];
    // Retain priority for instructions accepted during a teammate wait, even if the teammate
    // finishes before the lead can take its next turn. Select the oldest operator instruction.
    const instruction = own?.length && (lead.state === "waiting-teammate" || own.some(pending => pending.priority))
      ? own.find(pending => pending.receipt) : null;
    if (answer || instruction) {
      queue = own;
      item = answer || instruction;
    }
    if (!item || item.dispatching || this.pausedFor(lead) || this.holdTeam?.(lead.id) || this.runBlock(lead)) return;
    // The replacement's handoff runs first. Keep the item in the queue that moves to the successor.
    if (this.replaceDue(lead) && this.replaceSession(lead)) return;
    // An idle lead restored from disk has no runtime until its first delivery.
    r ??= this.rt(lead.id);
    r.drainingLeadInbox = item.dispatching = true;
    const wasHeld = r.leadInboxHeld;
    r.leadInboxHeld = r.leadInboxResume = false;
    try {
      const text = item.resolvedReview ?? (item.text + (item.board ? this.boardNote(lead.id) : ""));
      this.send(lead.id, text, {
        images: item.images,
        onDelivery: delivered => {
          r.drainingLeadInbox = item.dispatching = false;
          const sender = item.sender && this.get(item.sender);
          if (delivered) this.finishLeadDelivery(item, sender, queue);
          else {
            // A failed launch clears asksUser, but the accepted answer still owns the next turn.
            if (item === answer) item.retryAnswer = true;
            r.leadInboxHeld = true;
            r.leadInboxResume = false;
          }
          if (this.get(lead.id) === lead) this.emit("session", this.publicSession(lead));
          const parent = sender?.parent && this.get(sender.parent);
          if (parent && parent !== lead) {
            this.emit("session", this.publicSession(parent));
            this.drainLeadInbox(parent);
          }
        },
      });
    } catch {
      r.drainingLeadInbox = item.dispatching = false;
      r.leadInboxHeld = wasHeld;
      r.leadInboxResume = resume;
    }
  }

  /** @this {import("./hub-util.js").HubThis} */
  finishLeadDelivery(item, sender, queue) {
    const pending = sender ? this.rt(sender.id).pendingReports : queue;
    const index = pending.indexOf(item);
    if (index >= 0) pending.splice(index, 1);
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
