import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnCli } from "./cli.js";
import { redact } from "./redact.js";
import { CHILD_PROMPT, SPAWN_PROMPT, WRITING, pushWorkflowPrompt } from "./roles.js";
import { replyStyle } from "./style.js";
import { effectiveRoles } from "./settings.js";
import { pushGuardEnv } from "./push-guard.js";
import { codexTurn } from "./codex-turn.js";
import { isQuotaError } from "./limits.js";
import { checkKey, ctxOver } from "./state.js";
import { isQuestionTool } from "../../shared/dispatch/question-tools.ts";
import { CWD_ERROR, recoverSessionCwd, sessionCwdAvailable } from "./session-cwd.js";
import { badRequest, EFFORT_WORDS, AGY_MODES, CODEX_SANDBOX, checkPerm, checkEffort, MCP_SCRIPT, sessionEnv, clip, userContent, onJsonLines, activityOf } from "./hub-util.js";

const MERGE_PR_SCRIPT = fileURLToPath(new URL("./merge-pr.js", import.meta.url));
const MERGE_CHECKOUT_SCRIPT = fileURLToPath(new URL("./merge-checkout.js", import.meta.url));

/** Bash rules that reserve PR creation and remote merge commands for their Claude roles. */
export function ghPrDenied(role) {
  const out = [];
  if (role !== "pr") out.push("Bash(gh pr create:*)");
  if (role !== "merge") out.push("Bash(gh pr merge:*)", `Bash(${process.execPath} ${MERGE_PR_SCRIPT}:*)`);
  return out;
}

function geminiQuestionText(input) {
  if (!Array.isArray(input?.questions) || !input.questions.length) return "";
  const line = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const questions = input.questions.filter(q => line(q?.question));
  return questions.map((q, i) => {
    const question = line(q.question).replace(/[?？]$/, "");
    const options = (Array.isArray(q.options) ? q.options : []).flatMap(option => {
      const label = line(typeof option === "string" ? option : option?.label);
      const description = line(option?.description);
      return label ? [[label, description].filter(Boolean).join(" — ")] : [];
    });
    return [`질문 ${i + 1}/${questions.length}: ${question}${q.multiSelect ? " (복수 선택)" : ""}?`,
      ...options.map((option, index) => `${index + 1}. ${option}`)].join("\n");
  }).join("\n\n");
}

// Hub's CLI runners (claude / codex / gemini): start a turn, read its stream, end it.
// Mixed into Hub.prototype by hub.js, so `this` is the Hub.
export class HubRunners {
  /* ---------------- runners ---------------- */

  // Leads get the session-management tools; everyone else gets message_lead only.
  /** @this {import("./hub-util.js").HubThis} */
  mcpEnv(s) {
    return s.canSpawn
      ? { DISPATCH_URL: `http://127.0.0.1:${this.port}`, DISPATCH_PARENT: s.id }
      : { DISPATCH_URL: `http://127.0.0.1:${this.port}`, DISPATCH_SELF: s.id, DISPATCH_MODE: "child" };
  }

  /** @this {import("./hub-util.js").HubThis} */
  sessionEnv(s) {
    return pushGuardEnv(sessionEnv(s), this.root, this.store.file);
  }

  /** @this {import("./hub-util.js").HubThis} */
  systemPrompt(s) {
    // The merge role integrates in the project folder, which is separate from the lead's worktree.
    const where = s.canSpawn && s.worktree
      ? `\n\n[병합 위치] 네 작업 폴더 ${s.cwd}(브랜치 ${s.branch})는 통합 브랜치가 아니다. 머지 담당에게 통합 위치인 프로젝트 폴더 ${this.root}를 알려 준다. 통합 후 git -C ${this.root} log --oneline -1로 확인한다.`
      : "";
    const checkout = s.role === "merge"
      ? `\n\n[원격 PR 병합] 배열의 각 항목을 별도 인자로 실행하고 마지막 두 항목을 PR 번호와 검토한 전체 SHA로 바꾼다. ${JSON.stringify([process.execPath, MERGE_PR_SCRIPT, this.root, "<pr>", "<reviewedSha>"])}`
        + `\n\n[기본 체크아웃 갱신] 프로젝트 기본 체크아웃은 ${this.root}이다. 카드에 기록된 원격 커밋으로 갱신할 때 다음 배열의 각 항목을 별도 인자로 실행하고 마지막 항목을 검증된 SHA로 바꾼다. ${JSON.stringify([process.execPath, MERGE_CHECKOUT_SCRIPT, this.root, "<remoteTip>"])}`
      : "";
    // The role prompt is not saved (state.json keeps metadata only): after a restart it comes from the role.
    const prompt = s.prompt ?? effectiveRoles(this.roles, this.store, this.models).find(r => r.id === s.role)?.prompt;
    // Docs mode (#856): every role writes in the documents style (i-have-adhd rules, #737), not only 문서화.
    const writing = s.mode === "docs" && !prompt?.includes(WRITING) ? WRITING : "";
    const team = this.team();
    return [prompt, writing, pushWorkflowPrompt(s.role, team.allowedPushBranches ?? []),
      (s.canSpawn ? SPAWN_PROMPT : CHILD_PROMPT) + where + checkout, team.replyStyle ? replyStyle() : ""].filter(Boolean).join("\n\n");
  }

  /** @this {import("./hub-util.js").HubThis} */
  withPushWorkflow(s, prompt) {
    const workflow = pushWorkflowPrompt(s.role, this.team().allowedPushBranches);
    return workflow ? `${workflow}\n\n[작업]\n${prompt}` : prompt;
  }

  /** @this {import("./hub-util.js").HubThis} */
  start(s, prompt, images = null, onStart) {
    if (this.live.get(s.id)?.cwdRecovery) {
      this.push(s, { kind: "error", text: "세션 작업 폴더를 복구하고 있어요" });
      onStart?.(false);
      return;
    }
    s._killed = false;
    // Turn clock and token baseline for the web "thinking" line.
    s.turnStartedAt = Date.now();
    s.turnTokensBase = s.usage.input + s.usage.output + s.usage.cacheRead + s.usage.cacheWrite;
    const checkRun = () => {
      // A saved mode or effort that is no longer allowed must never run with looser permissions.
      const blocked = this.runBlock(s); // refuse before any spawn
      if (blocked) throw new Error(blocked);
      checkPerm(s.provider, s.perm);
      if (s.effort) checkEffort({ efforts: this.models.find(m => m.id === s.model)?.efforts || EFFORT_WORDS }, s.effort);
    };
    const fail = (error, cwdMissing = false) => {
      this.push(s, { kind: "error", text: error });
      if (cwdMissing) s.cwdMissing = true;
      else delete s.cwdMissing;
      this.touch(s, { status: "error", error });
      onStart?.(false);
    };
    const launch = () => {
      checkRun();
      if (!sessionCwdAvailable(s.cwd)) return fail(CWD_ERROR, true);
      delete s.cwdMissing;
      if (s.provider === "claude") this.startClaude(s, prompt, images, onStart);
      else if (s.provider === "gemini") this.startGemini(s, prompt, onStart);
      else this.startCodex(s, prompt, onStart);
    };
    try {
      if (s.worktree && (s.cwdMissing || !sessionCwdAvailable(s.cwd))) {
        checkRun();
        const runtime = this.rt(s.id);
        const { cwd, branch } = s;
        const alreadyPaused = this.pausedFor(s);
        const recovery = { cancelled: false };
        const stillCurrent = () => !recovery.cancelled && this.get(s.id) === s && !s._killed && !this.stopping &&
          !runtime.proc && s.cwd === cwd && s.branch === branch;
        runtime.cwdRecovery = recovery;
        void recoverSessionCwd(this.root, { cwd, branch, worktree: true }, stillCurrent).then(restored => {
          runtime.cwdRecovery = false;
          if (!stillCurrent()) return onStart?.(false);
          if (!restored) return fail(CWD_ERROR, true);
          if (!alreadyPaused && this.pausedFor(s)) return fail("사용량 한도로 일시정지 중이에요. 초기화되면 다시 보낼 수 있어요.");
          try { launch(); } catch (e) { fail(e.message); }
        });
        return;
      }
      launch();
    } catch (e) {
      // spawnCli refused (not an allowed CLI, or a real CLI under npm test): nothing started.
      fail(e.message);
    }
  }

  /** @this {import("./hub-util.js").HubThis} */
  attach(s, proc, exitEvent = "exit", onStart) {
    const r = this.rt(s.id);
    r.pendingClaudeInputs?.clear();
    r.proc = proc;
    r.ran = true; // see alive(): a per-turn CLI keeps its team alive between turns
    // The queue waits for the provider to acknowledge the new turn; a closed process cannot deliver it.
    const settleStart = delivered => {
      const callback = onStart;
      onStart = null;
      callback?.(delivered);
      return !!callback;
    };
    let stderr = "";
    proc.stderr.on("data", d => { stderr = (stderr + d).slice(-2000); });
    proc.on("error", e => {
      if (r.proc !== proc) return;
      r.proc = null;
      r.perms.clear();
      // The cwd can disappear after the preflight. Node reports ENOENT for either path.
      const cwdMissing = e.code === "ENOENT" && !sessionCwdAvailable(s.cwd);
      if (cwdMissing) s.cwdMissing = true;
      const error = cwdMissing ? CWD_ERROR : e.code === "ENOENT" ? "CLI를 찾을 수 없어요" : e.message;
      this.touch(s, { status: "error", error });
      settleStart(false);
    });
    proc.on(exitEvent, code => {
      if (r.proc !== proc) return;
      r.proc = null;
      r.perms.clear();
      const startupFailed = !!onStart && code === 0;
      settleStart(false);
      if (s._killed || s.status === "done") return this.touch(s, { status: "done" });
      if (s.status === "error") return;
      if (startupFailed || (s.status !== "idle" && ((code && code !== 130) || (s.provider === "openai" && code === 0)))) {
        const fallback = startupFailed ? "CLI가 턴을 시작하기 전에 닫혔어요" : code === 0 ? "Codex 턴 종료 이벤트를 받지 못했어요" : `exit ${code}`;
        const err = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300) || fallback;
        this.push(s, { kind: "error", text: err });
        return this.touch(s, { status: "error", error: err });
      }
      this.touch(s, { status: "idle" });
      if (s.provider === "openai") this.drainLeadInbox(s);
    });
    return settleStart;
  }

  /** @this {import("./hub-util.js").HubThis} */
  openPrompt(s, req) {
    this.rt(s.id).perms.set(req.requestId, req);
    const question = isQuestionTool(req.tool);
    this.push(s, { kind: "perm", tool: req.tool, text: clip(JSON.stringify(req.input), 600), requestId: req.requestId });
    this.touch(s, { status: "waiting", last: question ? "웹에서 답을 기다려요" : `${req.tool} 권한을 요청했어요` });
  }

  /** @this {import("./hub-util.js").HubThis} */
  startClaude(s, prompt, images = null, onStart) {
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--replay-user-messages", "--model", s.model, "--permission-mode", s.perm, "--permission-prompt-tool", "stdio"];
    if (s.effort) args.push("--effort", s.effort);
    const system = this.systemPrompt(s);
    if (system) args.push("--append-system-prompt", system);
    if (s.providerSessionId) args.push("--resume", s.providerSessionId);
    // Dispatch's own tools are pre-approved; the server enforces the guard and the child-session cap.
    args.push("--mcp-config", JSON.stringify({ mcpServers: { dispatch: {
      command: process.execPath, args: [MCP_SCRIPT], env: this.mcpEnv(s) } } }),
      "--allowedTools", "mcp__dispatch");
    // Only the PR and merge roles open or merge PRs (#1031); for Claude the CLI itself refuses it to the rest (#1034).
    // Codex and agy have no per-command deny, so there the rule stays in the prompt.
    const gh = ghPrDenied(s.role);
    if (gh.length) args.push("--disallowedTools", ...gh);
    // DISPATCH_URL / DISPATCH_SESSION let the plugin's length hook (hooks/long-session.mjs) find this session.
    const proc = this.spawnCli("claude", args, { cwd: s.cwd, env: { ...this.sessionEnv(s), DISPATCH_URL: `http://127.0.0.1:${this.port}`, DISPATCH_SESSION: s.id }, stdio: ["pipe", "pipe", "pipe"] });
    s._costBase = s.cost;
    const settleStart = this.attach(s, proc, "close", onStart);
    const r = this.rt(s.id);
    r.pauseInterrupted = false;
    r.claudeInterrupted = false;
    proc.stdin.on("error", () => {
      if (r.proc === proc && !s._killed) settleStart(false);
    });
    onJsonLines(proc.stdout, m => {
      if (r.proc !== proc || s._killed) return;
      // Init only identifies the CLI session. Claude can still reject its first turn.
      if ((m.type === "assistant" && m.message && !m.error && m.message.model !== "<synthetic>") ||
          (m.type === "control_request" && m.request?.subtype === "can_use_tool")) settleStart(true);
      if (m.type === "result" && settleStart(!m.is_error) && m.is_error) {
        // Retry a rejected first turn through a fresh CLI, with the same delivery check.
        r.proc = null;
        proc.kill("SIGTERM");
      }
      this.onClaude(s, m);
    });
    proc.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: userContent(prompt, images) } }) + "\n");
    this.touch(s, { status: "running", error: null });
  }

  /** @this {import("./hub-util.js").HubThis} */
  onClaude(s, m) {
    const r = this.rt(s.id);
    if (m.type === "user" && m.isReplay) {
      if (r.pendingClaudeInputs?.delete(m.uuid) && s.status === "idle") this.touch(s, { status: "running" });
      return;
    }
    // Work signals end an auto-remove grace period (a queued message may start a turn while status is idle).
    if (["assistant", "user", "control_request"].includes(m.type) || (m.type === "system" && m.subtype === "init")) this.cancelAutoRemove(s.id);
    switch (m.type) {
      case "system":
        if (m.subtype === "init" && m.session_id) this.touch(s, { providerSessionId: m.session_id });
        break;
      case "assistant": {
        const msg = m.message || {};
        // One API message can arrive as several lines (one per content block); count usage once.
        if (msg.usage && msg.id && !r.seenMsgIds.has(msg.id)) {
          r.seenMsgIds.add(msg.id);
          const u = msg.usage;
          const delta = { input: u.input_tokens || 0, output: u.output_tokens || 0,
            cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 };
          for (const k in delta) s.usage[k] += delta[k];
          s.ctx = delta.input + delta.cacheRead + delta.cacheWrite + delta.output;
          this.store.addDaily(s.model, s.role, delta);
          this.checkCtx(s); this.checkLong(s);
        }
        const content = msg.content || [];
        for (const c of content) {
          if (c.type === "text" && c.text.trim()) {
            this.push(s, { kind: "assistant", text: c.text });
            s.last = redact(clip(c.text, 400));
            r.lastText = c.text;
            if (!m.error && msg.model !== "<synthetic>") r.claudeTextSeq = r.seq;
          }
          else if (c.type === "tool_use") {
            this.push(s, { kind: "tool", name: c.name, text: clip(JSON.stringify(c.input), 600), ...(c.id ? { callId: c.id } : {}) });
            const key = c.name === "Bash" && checkKey(c.input?.command);
            if (key && c.id) r.checks.set(c.id, { key, kind: activityOf("Bash", c.input.command) });
          }
        }
        if (content.some(c => c.type === "tool_use")) r.claudeTextSeq = 0;
        this.touch(s, { status: r.perms.size ? "waiting" : "running" });
        break;
      }
      case "user":
        for (const c of (Array.isArray(m.message?.content) ? m.message.content : [])) {
          if (c.type === "tool_result") {
            r.claudeTextSeq = 0;
            const text = Array.isArray(c.content) ? c.content.map(x => x.text || "").join("") : c.content;
            this.push(s, { kind: "tool_result", text: clip(text, 1500), error: !!c.is_error, ...(c.tool_use_id ? { callId: c.tool_use_id } : {}) });
            const check = r.checks.get(c.tool_use_id);
            if (check) { r.checks.delete(c.tool_use_id); this.noteCheck(s, check, !c.is_error); }
          }
        }
        break;
      case "control_request":
        if (m.request?.subtype === "can_use_tool") {
          const req = { requestId: m.request_id, tool: m.request.tool_name, input: m.request.input,
            description: m.request.description || "", suggestions: m.request.permission_suggestions || [] };
          this.openPrompt(s, req);
        }
        break;
      case "rate_limit_event": {
        const w = m.rate_limit_info?.unifiedWindows || {};
        this.shared.observeClaude({
          five: w.five_hour,
          seven: w.seven_day,
          fable: w.seven_day_overage_included,
        }).catch(e => console.error("limits:", e.message)).finally(() => {
          this.emit("limits", this.limits);
          this.checkTickets();
        });
        break;
      }
      case "result": {
        // total_cost_usd is cumulative for the CLI process; carry over what earlier processes spent.
        if (typeof m.total_cost_usd === "number") {
          const base = s._costBase ?? 0;
          const next = base + m.total_cost_usd;
          if (next > s.cost) { this.store.addDaily(s.model, s.role, { cost: next - s.cost }); s.cost = next; }
        }
        const win = Object.values(m.modelUsage || {})[0]?.contextWindow;
        if (win) s.ctxWindow = win;
        if (m.is_error) {
          if (s.canSpawn && !r.pauseInterrupted) r.leadInboxHeld = true;
          this.push(s, { kind: "error", text: clip(m.result || m.subtype, 400) });
        }
        // Keep the last assistant text after tool activity as the successful turn's final answer.
        r.finalReportSeq = m.is_error || r.pauseInterrupted ? 0 : (r.claudeTextSeq ?? 0);
        r.claudeTextSeq = 0;
        const turnCompleted = !m.is_error && !r.claudeInterrupted;
        r.pauseInterrupted = false;
        r.claudeInterrupted = false;
        this.touch(s, { status: "idle", turns: s.turns + 1, turnsSinceRotate: (s.turnsSinceRotate ?? s.turns ?? 0) + 1 }, { turnCompleted });
        this.endTurn(s);
        break;
      }
    }
  }

  /** @this {import("./hub-util.js").HubThis} */
  startCodex(s, prompt, onStart) {
    // checkPerm (in start) already refused manual and acceptEdits; the sandbox never runs looser than the mode.
    const sandbox = CODEX_SANDBOX[s.perm];
    if (!sandbox) throw badRequest("알 수 없는 권한 모드예요");
    const runtime = this.rt(s.id);
    const handoff = runtime.codexHandoff;
    if (handoff) prompt = handoff + prompt;
    const first = !s.providerSessionId || !!handoff;
    const args = ["app-server", "--listen", "stdio://", "-c", `sandbox_mode="${sandbox}"`];
    // The server's own project root is canonical. Codex protects .git by default, so
    // allow its in-project directory explicitly. A linked or redirected Git dir stays protected.
    const gitDir = path.join(this.root, ".git");
    const mergeRoots = s.role === "merge" && sandbox === "workspace-write" &&
      lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() ? [this.root, gitDir] : null;
    // A workspace-write sandbox implicitly grants its cwd. Refuse the project
    // checkout before spawning, including saved sessions and worktree fallbacks.
    if (sandbox === "workspace-write" && !mergeRoots && realpathSync(s.cwd) === realpathSync(this.root)) {
      throw badRequest("Codex 자동 세션에 쓸 수 있는 별도 worktree가 필요해요");
    }
    if (mergeRoots) args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(mergeRoots)}`);
    const env = Object.entries(this.mcpEnv(s)).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(",");
    args.push("-c", `mcp_servers.dispatch.command=${JSON.stringify(process.execPath)}`,
      "-c", `mcp_servers.dispatch.args=[${JSON.stringify(MCP_SCRIPT)}]`,
      "-c", `mcp_servers.dispatch.env={${env}}`,
      "-c", `mcp_servers.dispatch.default_tools_approval_mode="approve"`);
    const system = this.systemPrompt(s);
    const text = (first || s.role === "merge") && system ? `[역할]\n${system}\n\n[작업]\n${prompt}` : this.withPushWorkflow(s, prompt);
    const proc = this.spawnCli("codex", args, { cwd: s.cwd, env: this.sessionEnv(s), stdio: ["pipe", "pipe", "pipe"] });
    const settleStart = this.attach(s, proc, "close", onStart);
    this.cancelAutoRemove(s.id);
    runtime.lastText = "";
    let finalSeq = 0;
    this.touch(s, { status: "running", error: null, ctx: null, ctxWindow: 0, ctxHigh: null });
    codexTurn(proc, {
      threadId: s.providerSessionId, cwd: s.cwd, model: s.model, sandbox, mergeRoots, text,
      effort: s.effort ? checkEffort({ efforts: EFFORT_WORDS }, s.effort) : null,
      active: () => runtime.proc === proc && !s._killed && s.status !== "done",
      started: providerSessionId => this.touch(s, { providerSessionId }),
      accepted: () => {
        if (handoff && runtime.codexHandoff === handoff) runtime.codexHandoff = null;
        settleStart(true);
      },
      usage: (delta, ctx, ctxWindow) => {
        if (delta) {
          for (const k in delta) s.usage[k] += delta[k];
          this.store.addDaily(s.model, s.role, delta);
          this.checkLong(s);
        }
        s.ctxReported = true;
        s.ctx = ctx;
        s.ctxWindow = ctxWindow;
        if (ctxOver(s, this.team())) this.checkCtx(s);
        else s.ctxHigh = null;
        this.touch(s);
      },
      item: it => {
        this.onCodexItem(s, it);
        if (it.type === "agentMessage" && it.phase === "final_answer" && typeof it.text === "string" && it.text.trim()) finalSeq = runtime.seq;
      },
      question: req => this.openPrompt(s, req),
      resolved: requestId => {
        if (runtime.perms.delete(requestId)) this.touch(s, { status: runtime.perms.size ? "waiting" : "running" });
      },
      finish: (status, error) => {
        settleStart(false);
        if (status === "completed") {
          runtime.finalReportSeq = finalSeq;
          this.touch(s, { status: "idle", turns: s.turns + 1, turnsSinceRotate: (s.turnsSinceRotate ?? s.turns ?? 0) + 1 }, { turnCompleted: true });
          this.endTurn(s);
        } else if (status === "interrupted") {
          this.touch(s, { status: "idle" });
        } else {
          this.push(s, { kind: "error", text: clip(error, 400) });
          this.touch(s, { status: "error", error: clip(error, 300) });
        }
      },
    });
  }

  /** @this {import("./hub-util.js").HubThis} */
  onCodexItem(s, it) {
    this.cancelAutoRemove(s.id);
    if (it.type === "agentMessage" && typeof it.text === "string") {
      this.push(s, { kind: "assistant", text: it.text });
      s.last = redact(clip(it.text, 400));
      this.rt(s.id).lastText = it.text;
    } else if (it.type === "commandExecution") {
      const error = it.status === "failed" || it.status === "declined" || (typeof it.exitCode === "number" && it.exitCode !== 0);
      this.push(s, { kind: "tool", name: "shell", text: clip(it.command, 600), final: true, error });
      if (it.aggregatedOutput) this.push(s, { kind: "tool_result", text: clip(it.aggregatedOutput, 1500), error, final: true });
      const key = typeof it.exitCode === "number" && checkKey(it.command);
      if (key) this.noteCheck(s, { key, kind: activityOf("shell", it.command) }, !error);
    } else if (it.type === "fileChange") {
      this.push(s, { kind: "tool", name: "edit", text: clip((it.changes || []).map(c => `${c.kind.type} ${c.path}`).join("\n"), 600), final: true });
    } else if (it.type === "mcpToolCall") {
      this.push(s, { kind: "tool", name: `${it.server}.${it.tool}`, text: clip(JSON.stringify(it.arguments), 600), final: true, error: it.status === "failed" });
    } else return;
    this.touch(s);
  }

  /** @this {import("./hub-util.js").HubThis} */
  startGemini(s, prompt, onStart) {
    // agy has no approval channel in headless mode: checkPerm (in start) refused manual, and the other
    // modes map to agy's own --mode. --dangerously-skip-permissions is never passed (CLAUDE.md: no
    // bypass, refuse instead). If agy cannot run a tool headless in a mode, the turn fails and says so.
    const mode = AGY_MODES[s.perm];
    if (!mode) throw badRequest("알 수 없는 권한 모드예요");
    const first = !s.providerSessionId;
    const system = this.systemPrompt(s);
    const textPrompt = (first || s.role === "merge") && system ? `[역할]\n${system}\n\n[작업]\n${prompt}` : this.withPushWorkflow(s, prompt);
    const args = ["-p", textPrompt, "--output-format", "stream-json", "--model", s.model, "--mode", mode];
    if (s.effort) args.push("--effort", s.effort);
    if (s.providerSessionId) args.push("--conversation", s.providerSessionId);
    // Same environment as Claude/Codex (headless Playwright, own git env), plus the MCP variables.
    const env = { ...this.sessionEnv(s), ...this.mcpEnv(s) };
    const proc = this.spawnCli("agy", args, { cwd: s.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const settleStart = this.attach(s, proc, "close", onStart);
    // One agy process is one turn. Its answer arrives as text_delta chunks; they add up in `turn.text`.
    const turn = { text: "", ended: false };
    this.rt(s.id).agyTurn = turn;
    onJsonLines(proc.stdout, m => {
      if (this.live.get(s.id)?.proc === proc && !s._killed && !turn.ended) {
        // The CLI can emit init and echo its input before the provider accepts the turn.
        if (m.event === "step_update") {
          const step = m.step_update;
          if ((step?.step_type === "agent_response" && (step.text_delta || step.text)) ||
              (step?.step_type === "tool" && ["ACTIVE", "DONE"].includes(step.state))) settleStart(true);
        }
        if (m.event === "result") settleStart(!!m.result?.status && m.result.status !== "ERROR");
      }
      this.onGemini(s, m, turn);
    });
    // No result event before agy exited cleanly (the line was lost): the turn still ends with what agy said,
    // so the lead gets the report. Only for exit code 0 of the current turn: a signal (interrupt, rotate,
    // stopAll) gives code null and is handled elsewhere; an old process closing after rotate() must not
    // touch the new turn. A failed exit is left to attach().
    proc.on("close", code => {
      if (this.live.get(s.id)?.agyTurn !== turn || s._killed || s.status === "done") return;
      if (code === 0 && !turn.ended && s.status !== "error") this.endGeminiTurn(s, turn);
      else this.drainLeadInbox(s);
    });
    this.touch(s, { status: "running", error: null });
  }

  /** Stores a finished agy turn's answer as `last` and hands it to the lead (once per turn). Every turn
   *  replaces `last` and reports, even one with no answer: agy ends a turn whose tool needed a permission
   *  headless mode cannot ask for with an empty response (denied_actions), and keeping the previous answer
   *  left the lead waiting for a report that never came (#846). */
  /** @this {import("./hub-util.js").HubThis} */
  endGeminiTurn(s, turn, response, denied) {
    turn.ended = true;
    const hasResponse = typeof response === "string" && !!response.trim();
    let text = hasResponse ? response : turn.text.trim() ? turn.text : "";
    const deniedActions = Array.isArray(denied) ? denied : [];
    const blocked = deniedActions
      .map(d => [d?.display_name, d?.action].filter(Boolean).join(" ")).filter(Boolean);
    const runtime = this.rt(s.id);
    // Only provider text counts toward finish. Synthetic reports still tell teammates why a turn ended.
    runtime.finalReportSeq = hasResponse ? ++runtime.seq : blocked.length ? 0 : (turn.reportSeq ?? 0);
    if (turn.question && deniedActions.length && deniedActions.every(d => [d?.display_name, d?.action].some(isQuestionTool))) {
      // agy cannot take a tool response on stdin. Finish with the normal text question
      // so the answer becomes the next message in this same conversation.
      text = turn.question;
      this.push(s, { kind: "assistant", text });
    } else if (blocked.length) {
      const note = `[Dispatch] agy가 headless에서 허락을 물을 수 없어 막은 도구: ${[...new Set(blocked)].join(", ")}. 이 턴은 거기서 끝났다.`;
      this.push(s, { kind: "info", text: note });
      text = text ? `${text.trimEnd()}\n\n${note}` : note;
    }
    if (!text) text = "[Dispatch] 답변 없이 턴이 끝났다.";
    s.last = redact(clip(text, 400));
    runtime.lastText = text;
    this.touch(s, { status: "idle", turns: s.turns + 1, turnsSinceRotate: (s.turnsSinceRotate ?? s.turns ?? 0) + 1 }, { turnCompleted: !blocked.length });
    this.endTurn(s);
  }

  /** `turn` is the agy process's own turn; lines from a process that is no longer current (rotate) change no
   *  text, state or report, only add their token usage. Without `turn` the current one is used. */
  /** @this {import("./hub-util.js").HubThis} */
  onGemini(s, m, turn) {
    const r = this.rt(s.id);
    const cur = r.agyTurn ??= { text: "", ended: false };
    const stale = !!turn && turn !== cur;
    turn = cur;
    if (m.event === "step_update" && !stale) this.cancelAutoRemove(s.id);
    switch (m.event) {
      case "init":
        if (m.conversation_id && !stale) this.touch(s, { providerSessionId: m.conversation_id });
        break;
      case "step_update": {
        const su = m.step_update || {};
        if (su.step_type === "agent_response") {
          // text_delta is a chunk of the answer, not the whole of it. Only without one is `text` read, as the
          // answer so far (replaced, never appended, so a cumulative field cannot double the text).
          const chunk = su.text_delta ?? "";
          if (!stale && !turn.ended && (chunk || su.text)) {
            if (chunk) turn.text += chunk;
            else turn.text = String(su.text);
            const shown = chunk || String(su.text);
            if (shown.trim()) {
              this.push(s, { kind: "assistant", text: shown });
              turn.reportSeq = r.seq;
            } else if (!turn.text.trim()) turn.reportSeq = 0;
            if (turn.text.trim()) {
              s.last = redact(clip(turn.text, 400));
              r.lastText = turn.text;
            }
          }
          if (su.usage) {
            const u = su.usage;
            const delta = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_tokens || 0, cacheWrite: 0 };
            for (const k in delta) s.usage[k] += delta[k];
            if (!stale) { s.ctx = delta.input + delta.output; this.checkCtx(s); this.checkLong(s); }
            this.store.addDaily(s.model, s.role, delta);
          }
        } else if (stale) {
          // an old process's tool steps are not shown
        } else if (su.step_type === "tool") {
          // A streamed message before tool activity cannot be the turn's final answer.
          turn.reportSeq = 0;
          if (su.state === "ACTIVE") {
            if (isQuestionTool(su.tool_name)) turn.question = geminiQuestionText(su.tool_info?.parameters);
            this.push(s, { kind: "tool", name: su.tool_name, text: clip(JSON.stringify(su.tool_info?.parameters || {}), 600) });
          } else if (su.state === "DONE") {
            this.push(s, { kind: "tool_result", text: clip(su.tool_info?.output || "", 1500), error: false });
          }
        }
        this.touch(s);
        break;
      }
      case "result": {
        const res = m.result || {};
        if (stale || turn.ended) break;
        if (res.status === "ERROR") {
          turn.ended = true;
          if (res.response && res.response.trim()) {
            s.last = redact(clip(res.response, 400));
            this.rt(s.id).lastText = res.response;
          }
          if (isQuotaError(res.error)) this.setGeminiQuota(res.error);
          this.push(s, { kind: "error", text: clip(res.error || "Turn failed", 400) });
          this.touch(s, { status: "error", error: clip(res.error || "Turn failed", 300) });
        } else {
          this.endGeminiTurn(s, turn, res.response ?? m.response, res.denied_actions);
        }
        break;
      }
    }
  }
}
