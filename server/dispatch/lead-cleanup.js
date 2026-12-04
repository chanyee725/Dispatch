import { isCommitSha, isFullCommitSha, resolveBranchTip, verifyMerged } from "./git.js";
import { taskIssue } from "./task-close.js";

function isFinishedCard(card, explicit) {
  if (card.stage !== "done") return false;
  const proof = card.mergeCheck;
  const candidate = card.commit ?? null;
  if (card.localIntegration) {
    return isFullCommitSha(candidate) && proof?.ok === true && proof.commit === candidate.toLowerCase() &&
      !!card.integrationTarget && proof.base === card.integrationTarget;
  }
  // Only an explicit finish may rely on setTask's skipped check for work without a candidate.
  if (explicit && candidate === null && proof?.ok === null && proof.commit === null && proof.base === null) return true;
  // A done card with a SHA can be checked directly even when its closure had no merge proof.
  // Keep rejecting failed checks and proof that pins a different commit.
  if (isCommitSha(candidate)) {
    return proof?.ok !== false && (!proof?.commit ||
      (isCommitSha(proof.commit) && proof.commit.toLowerCase().startsWith(candidate.toLowerCase())));
  }
  if (proof?.ok !== true || proof.via === "issue") return false;
  if (proof.via === "pr") {
    // An issue-linked PR can close the card, but cannot prove a named commit or branch merged.
    return candidate === null && proof.candidate === null && proof.issue != null && proof.issue === taskIssue(card);
  }
  return candidate !== null && proof.candidate === candidate && isCommitSha(proof.commit);
}

// Lead lifecycle is separate from the teammate cleanup that follows report delivery.
export class LeadCleanup {
  constructor(hub) {
    this.hub = hub;
    this.pending = new Map();
    this.config = hub.team();
    for (const event of ["session", "tasks", "tickets", "removed"]) {
      hub.on(event, () => this.reconcile());
    }
  }

  cards(id) {
    return Object.values(this.hub.store.data.tasks || {}).filter(t => t.lead === id);
  }

  candidates(id) {
    return this.cards(id).filter(t => t.commit)
      .map(card => ({ card, ref: card.commit, sha: card.mergeCheck?.commit, target: card.integrationTarget }));
  }

  /** Refuse unsafe cleanup even when a lead requests finish explicitly. */
  blocked(lead, { explicit = false, endingTurn = false } = {}) {
    if (!lead?.canSpawn) return "not-lead";
    const { hub } = this;
    if (this.stopped) return "status";
    const runtime = hub.live.get(lead.id);
    if (lead.asksUser || runtime?.perms.size || !hub.leadInboxQueues(lead).next().done ||
        runtime?.leadInboxHeld || runtime?.drainingLeadInbox || lead.interrupted || hub.holdTeam?.(lead.id)) return "waiting";
    if (lead.status !== "idle" && !(endingTurn && lead.status === "running")) return "status";
    if (Object.values(hub.store.data.tickets || {}).some(t => t.lead === lead.id && t.status === "open")) return "ticket";

    const cards = this.cards(lead.id);
    if (!cards.every(card => isFinishedCard(card, explicit))) return "board";
    // Explicit finish can close a lead whose work did not require a board card.
    if (!explicit && !cards.length) return "board";
    const sessions = hub.sessions;
    const children = sessions.filter(s => s.parent === lead.id);
    if (hub.isTeamParking(lead.id, ...children.map(s => s.id))) return "team";
    if (children.some(s => s.status !== "done" || s.canSpawn || sessions.some(c => c.parent === s.id))) return "team";
    return null;
  }

  async request(id) {
    const lead = this.hub.get(id);
    const options = { explicit: true, endingTurn: true };
    const blocked = this.blocked(lead, options);
    if (blocked) return { ok: false, reason: blocked };

    const candidates = this.candidates(id);
    if (candidates.length) {
      const { turns, status } = lead;
      const verified = await this.verifyCandidates(candidates);
      if (this.hub.get(id) !== lead) return { ok: false, reason: "not-lead" };
      const blocked = this.blocked(lead, options);
      if (blocked) return { ok: false, reason: blocked };
      if (lead.turns !== turns || lead.status !== status) return { ok: false, reason: "status" };
      if (!verified || !this.sameCandidates(id, candidates)) return { ok: false, reason: "board" };
    }

    let job = this.pending.get(id);
    if (!job) this.pending.set(id, job = { lead, timer: null });
    // Promote an already armed automatic job without extending its grace period.
    job.explicit = true;
    job.awaitingReport = lead.status === "running";
    if (job.awaitingReport) {
      const runtime = this.hub.rt(id);
      runtime.finishReportAfterSeq = runtime.seq;
    }
    this.refresh(lead);
    return { ok: true };
  }

  cancel(id) {
    const job = this.pending.get(id);
    if (job) clearTimeout(job.timer);
    this.pending.delete(id);
  }

  settingsChanged() {
    this.config = this.hub.team();
    this.reconcile();
  }

  automaticEnabled() {
    // A save in progress can suspend cleanup immediately, and only a successful save can enable it.
    return this.config.autoRemoveFinishedLeads === true && this.hub.team().autoRemoveFinishedLeads === true;
  }

  stop() {
    this.stopped = true;
    for (const id of this.pending.keys()) this.cancel(id);
  }

  scheduled(lead) {
    const job = this.pending.get(lead.id);
    // Do not rotate the lead while its cleanup eligibility is being verified.
    return !!(job?.timer || job?.checking) && this.eligible(lead.id, job);
  }

  reconcile() {
    if (!this.pending.size && !this.automaticEnabled()) return;
    for (const [id, job] of this.pending) {
      if (this.hub.get(id) !== job.lead) this.cancel(id);
    }
    for (const lead of this.hub.sessions) {
      if (lead.canSpawn) this.refresh(lead);
    }
  }

  refresh(lead) {
    const id = lead.id;
    let job = this.pending.get(id);
    if (job?.removing) return;
    const explicit = job?.explicit === true;
    // A finish request made inside a running turn waits until that turn posts its final answer.
    if ((!explicit && !this.automaticEnabled()) ||
        this.blocked(lead, { explicit, endingTurn: explicit && job.awaitingReport })) {
      this.cancel(id);
      return;
    }
    if (lead.status !== "idle" || job?.timer || job?.checking) return;
    const runtime = this.hub.live.get(id);
    // A fresh idle request can arm its own timer. Automatic retries still need the report.
    if (runtime?.finishReportAfterSeq !== undefined) {
      if ((runtime.finalReportSeq ?? 0) > runtime.finishReportAfterSeq) {
        delete runtime.finishReportAfterSeq;
      } else if (!explicit || job.awaitingReport) {
        this.cancel(id);
        return;
      }
    }
    if (job) delete job.awaitingReport;
    if (!job) this.pending.set(id, job = { lead, timer: null });
    this.checkCandidates(id, job, () => {
      job.timer = setTimeout(() => this.expire(id, job), this.config.autoRemoveGraceSec * 1000);
      job.timer.unref?.();
    });
  }

  async verifyCandidates(candidates) {
    const { root } = this.hub;
    const checks = await Promise.all(candidates.map(async ({ card, ref, sha, target }) => {
      const hash = isCommitSha(ref);
      const check = await verifyMerged(root, hash ? ref : sha, {
        localIntegration: card.localIntegration, integrationTarget: target, allowedPushBranches: this.hub.team().allowedPushBranches,
      });
      if (!check.ok || (sha && check.commit !== sha.toLowerCase())) return false;
      if (card.localIntegration && !this.hub.team().allowedPushBranches.includes(target)) return false;
      return hash || await resolveBranchTip(root, ref) === check.commit;
    }));
    return checks.every(Boolean);
  }

  sameCandidates(id, candidates) {
    const current = this.candidates(id);
    return current.length === candidates.length && current.every(({ card, ref, sha, target }, i) =>
      card === candidates[i].card && ref === candidates[i].ref && sha === candidates[i].sha && target === candidates[i].target);
  }

  checkCandidates(id, job, proceed) {
    const candidates = this.candidates(id);
    if (!candidates.length) return proceed();

    job.checking = this.verifyCandidates(candidates).then(verified => {
      if (this.pending.get(id) !== job) return;
      job.checking = null;
      if (!verified || !this.eligible(id, job) || !this.sameCandidates(id, candidates)) {
        this.cancel(id);
        return;
      }
      proceed();
    });
  }

  eligible(id, job) {
    return this.hub.get(id) === job.lead && !this.blocked(job.lead, { explicit: job.explicit }) &&
      (job.explicit || this.automaticEnabled());
  }

  expire(id, job) {
    if (this.pending.get(id) !== job) return;
    if (!this.eligible(id, job)) {
      this.cancel(id);
      return;
    }
    this.checkCandidates(id, job, () => this.finish(id, job));
  }

  finish(id, job) {
    const { hub } = this;
    job.removing = true;
    try {
      // An editor can save an ignored file after any Git status check, so retain the worktrees.
      const children = hub.sessions.filter(s => s.parent === id);
      for (const child of children) hub.remove(child.id, { keepWorktree: true });
      hub.remove(id, { keepWorktree: true });
      hub.emit("leadFinished", { id, reason: job.explicit ? "explicit" : "automatic" });
    } finally {
      this.cancel(id);
    }
  }
}
