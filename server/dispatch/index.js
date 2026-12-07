// Dispatch module: agent sessions, task board and usage limits for the git project that holds the
// workspace (merged from the standalone Dispatch server, issue #87). See docs/design/dispatch-integration.md.
//
// Writes: <project>/.dispatch/ (state.json, session worktrees) and ~/.dispatch/limits.json (usage
// limits shared with other servers). Transcripts stay in memory. Off when the workspace is not in a
// git project, or another server already uses the project's state folder (project.js, E13): the
// drawing tool works on its own and GET /api/dispatch says why.
import path from "node:path";
import { ownGitEnv, runCli } from "./cli.js";
import { accountUsage, cachedCodexUsage, codexAccountUsage, readClaudeUsage, supportsClaudeUsage } from "./account-usage.js";
import { cancelLogin, claudeAccount, login, loginWithKey, logout, PROVIDER_IDS, providerStatus, publicStatus } from "./auth.js";
import { Burn } from "./burn.js";
import { Store } from "./dispatch-store.js";
import { currentBranch } from "./git.js";
import { Ledger } from "./ledger.js";
import { accountLabelOf } from "../../shared/dispatch/accounts.ts";
import { Hub } from "./hub.js";
import { isOpenStatus } from "./hub-util.js";
import { createPrStatus } from "./pr-status.js";
import { createBranchTree, createLiveBranches } from "./live-branches.js";
import { createIssueList } from "./issues.js";
import { createAccountsComment } from "./pr-comment.js";
import { findProject, OFF_MESSAGES } from "./project.js";
import { createConnectionIdentity, listServiceProjects, registeredIdentity } from "./service-projects.js";
import { sessionState } from "./state.js";
import { claimState } from "./state-migrate.js";
import { SharedLimits } from "./limits.js";
import { agyModels, builtinGeminiModels, codexModels, staticModels } from "./models.js";
import { remoteBoardSession } from "./remote-board-session.js";
import { PERMS, ROLES } from "./roles.js";
import { adapt, routeTable } from "./routes.js";
import { CWD_ERROR, refreshSessionCwds } from "./session-cwd.js";
import { patchProfiles, profileGrid, readStored, resolveProfile } from "./mode-profiles.js";
import { checkAllowedPushBranches, effectiveRoles, GUARD_DEFAULTS, patchGuard, patchTeamSettings, teamSettings } from "./settings.js";
import { DISPATCH_SETTINGS_KEYS, selectKeys } from "./settings-migration.js";
import { UserDefaults } from "../user-defaults.js";

/** Hub events forwarded to the shared SSE stream; none collides with Drawing's `workspace`. */
export const HUB_EVENTS = ["session", "message", "live", "limits", "removed", "tasks", "tickets", "leadFinished"];


// The project board needs availability to enable model choices and thresholds for its attention rows.
const boardProviders = providers => Object.fromEntries(PROVIDER_IDS
  .filter(id => Object.hasOwn(providers, id))
  .map(id => [id, { connected: providers[id]?.connected === true }]));
const numberOr = (value, fallback) => Number.isFinite(value) ? value : fallback;
const boardSettings = ({ guard } = {}) => ({
  guard: {
    enabled: guard?.enabled === true,
    five: numberOr(guard?.five, GUARD_DEFAULTS.five),
    seven: numberOr(guard?.seven, GUARD_DEFAULTS.seven),
  },
});
const boardLimits = limits => ({
  five: numberOr(limits.five, null),
  seven: numberOr(limits.seven, null),
  fable: numberOr(limits.fable, null),
  fiveReset: numberOr(limits.fiveReset, null),
  sevenReset: numberOr(limits.sevenReset, null),
  fableReset: numberOr(limits.fableReset, null),
});
const boardModels = models => models.map(({ id, label, provider, efforts, defaultEffort, contextWindow }) =>
  ({ id, label, provider, efforts, defaultEffort, contextWindow }));

const boardRoles = roles => roles.map(({ id, name, model, perm, prompt, canSpawn }) => ({ id, name, model, perm, prompt, canSpawn }));

function remoteBoardSnapshot({ project, roles, perms, models, providers, limits, settings, sessions, tasks, tickets }) {
  return {
    project: { name: project.name },
    roles: boardRoles(roles),
    perms,
    models: boardModels(models),
    providers: boardProviders(providers),
    limits: boardLimits(limits),
    settings: boardSettings(settings),
    sessions: sessions.map(remoteBoardSession), tasks, tickets,
  };
}

const REMOTE_BOARD_EVENTS = new Set(["message", "live", "removed", "tasks", "tickets"]);
export function remoteBoardEvent(event, data) {
  switch (event) {
    case "snapshot": return remoteBoardSnapshot(data);
    case "session": return remoteBoardSession(data);
    case "providers": return boardProviders(data);
    case "settings": return boardSettings(data);
    case "limits": return boardLimits(data);
    case "models": return boardModels(data);
    case "roles": return boardRoles(data);
    default: return REMOTE_BOARD_EVENTS.has(event) ? data : undefined;
  }
}

/** Every provider "not checked yet": what the UI shows before a provider is connected. */
const UNCHECKED = Object.fromEntries(PROVIDER_IDS.map(id => [id, { installed: null, connected: false, busy: false, url: null, error: null }]));

/**
 * Starts Dispatch for the project at `root`. `deps` replaces the parts that start CLIs or touch the
 * home folder, so tests run with fakes: { providerStatus, codexModels, limitsFile, login, loginWithKey,
 * logout, cancelLogin, spawnCli } (spawnCli as in ./cli.js: the session runners start every agent CLI through it).
 * `deps.globalSettings` is the server's shared settings store. Direct Hub tests keep project settings in memory.
 */
export async function createDispatch({ root, broadcast, port, workspaceDir, layout, connectionIdentity = null, deps = {} }) {
  const dep = { providerStatus, claudeAccount, codexModels, agyModels, readClaudeUsage, login, loginWithKey, logout, cancelLogin, ...deps };
  const store = new Store(root, ...(layout ? [layout] : []));
  await store.load();
  const userDefaults = dep.userDefaults ?? new UserDefaults(null);
  const globalSettings = dep.globalSettings;
  const preferences = globalSettings ?? userDefaults;
  if (globalSettings) store.useSharedSettings(() => selectKeys(globalSettings.currentSync(), DISPATCH_SETTINGS_KEYS));
  else {
    const { team, guard } = userDefaults.values;
    if (team) store.data.settings.team = { ...store.data.settings.team, ...team };
    if (guard) store.data.settings.guard = { ...store.data.settings.guard, ...guard };
  }
  const models = staticModels();
  // Claude limits and the Gemini quota live in ~/.dispatch/limits.json, shared by every server.
  const limits = new SharedLimits(...(dep.limitsFile ? [dep.limitsFile] : []));
  await limits.load({ claude: store.data.limits, gemini: store.data.geminiQuota }).catch(e => console.error("dispatch limits:", e.code ?? e.name));
  // Per-project copies saved by an older version: merged into the shared file above, then dropped.
  if ("limits" in store.data || "geminiQuota" in store.data) { delete store.data.limits; delete store.data.geminiQuota; store.save(); }
  const hub = new Hub({ root, store, models, roles: ROLES, port, limits, workspaceDir, spawnCli: dep.spawnCli });
  for (const s of hub.sessions) {
    if (s.status === "error" && s.cwdMissing === true) s.error = CWD_ERROR;
  }

  // A provider counts as connected only after the user connects it here, even if its CLI is already
  // logged in on this machine (`cliLoggedIn` keeps the CLI's own state). Until one is connected no
  // CLI is started at all, not even for a status check.
  const enabled = () => store.data.settings.enabled || {};
  const anyEnabled = () => Object.values(enabled()).some(Boolean);
  const decorate = raw => {
    const out = {};
    for (const [id, p] of Object.entries(publicStatus(raw))) out[id] = { ...p, cliLoggedIn: p.connected, connected: p.connected && !!enabled()[id] };
    return out;
  };
  let providers = decorate(UNCHECKED);
  const newCodexUsage = () => cachedCodexUsage(() => codexAccountUsage(dep.spawnCli));
  let readCodexUsage = newCodexUsage();
  const readAccountUsage = id => accountUsage(id, { providers: () => providers, hub }, { codex: readCodexUsage });
  // Set by close(): a login that ends later must not save state or broadcast on a closed server.
  let closed = false;
  let codexLoaded = false;
  const pollClaude = () => {
    const provider = providers.claude;
    if (closed || !supportsClaudeUsage(provider)) return;
    return limits.pollClaude(async () => {
      if (closed || !supportsClaudeUsage(providers.claude)) return {};
      const windows = await dep.readClaudeUsage();
      return !closed && supportsClaudeUsage(providers.claude) ? windows : {};
    });
  };
  async function refreshProviders({ baseline = false } = {}) {
    if (closed) return;
    const next = decorate(await dep.providerStatus());
    if (next.openai?.connected !== providers.openai?.connected || next.openai?.method !== providers.openai?.method) {
      readCodexUsage = newCodexUsage();
    }
    providers = next;
    pollClaude()?.catch(e => console.error("dispatch Claude usage:", e.code ?? e.name));
    // Codex publishes its model list through its own CLI: asked once, only after OpenAI Codex is connected here.
    // An empty answer (codex failed) is asked again on the next refresh.
    if (providers.openai?.connected && !codexLoaded) {
      codexLoaded = true;
      const list = await dep.codexModels();
      if (!list.length) codexLoaded = false;
      const add = list.filter(m => !models.some(x => x.id === m.id && x.provider !== "gemini"));
      if (add.length) {
        // Model picks use IDs alone, so Codex owns any exact match in the Gemini cache.
        const keep = models.filter(m => m.provider !== "gemini" || !add.some(x => x.id === m.id));
        models.splice(0, models.length, ...keep, ...add);
        publishModels();
      }
    }
    await refreshGeminiModels();
    broadcast("providers", providers, { baseline });
  }
  // Role defaults fall back when their saved model leaves the list, so they travel with every model list change.
  function publishModels() {
    broadcast("models", models);
    broadcast("roles", effectiveRoles(ROLES, store, models));
  }
  // Gemini's models come from `agy models`: asked on provider connect/refresh and by a manual refresh, cached in `models`
  // (shared with the hub). Disconnection or a CLI failure restores the built-in list.
  let geminiRefresh = 0;
  async function refreshGeminiModels() {
    if (closed) return;
    const refresh = ++geminiRefresh;
    const fetched = enabled().gemini && providers.gemini?.connected ? await dep.agyModels() : [];
    if (closed || refresh !== geminiRefresh) return;
    const rest = models.filter(m => m.provider !== "gemini");
    const available = m => !rest.some(x => x.id === m.id);
    const discovered = enabled().gemini ? fetched.filter(available) : [];
    const list = discovered.length ? discovered : builtinGeminiModels().filter(available);
    const same = models.filter(m => m.provider === "gemini");
    if (same.length === list.length && same.every((m, i) => m.id === list[i].id && m.label === list[i].label)) return;
    const at = models.findIndex(m => m.provider === "gemini");
    models.splice(0, models.length, ...rest.slice(0, Math.max(at, 0)), ...list, ...rest.slice(Math.max(at, 0)));
    publishModels();
  }
  const setEnabled = (id, on) => {
    if (closed) return;
    if (id === "openai") readCodexUsage = newCodexUsage();
    const projectSettings = store.projectSettings ?? store.data.settings;
    projectSettings.enabled = { ...enabled(), [id]: on };
    store.save();
  };
  // A session's folder must be a top-level workspace folder; the workspace module knows them (none in tests of the hub alone).
  if (dep.topFolders) hub.topFolders = dep.topFolders;
  hub.isConnected = provider => !!providers[provider]?.connected;
  hub.burn = new Burn(store); // $/h per session and the burnWarn flag, on every session object

  for (const ev of HUB_EVENTS) {
    hub.on(ev, (data, options) => broadcast(ev, ev === "tasks" ? hub.publicTasks(data) : data, options));
  }

  // Which sessions, models and accounts worked on which issue (#747), kept past session removal. A new session
  // takes the account label its provider has now; after each turn the branch its folder is on is noted (the
  // issue a branch like feat/747-x names).
  hub.accountLabel = provider => accountLabelOf(preferences.currentSync().accountLabels, provider);
  const ledger = new Ledger(store);
  for (const s of hub.sessions) ledger.sync(s);
  const lastStatus = new Map();
  hub.on("session", s => {
    ledger.sync(s);
    if (lastStatus.get(s.id) === s.status) return;
    lastStatus.set(s.id, s.status);
    if (!s.cwd || !["idle", "done", "error"].includes(s.status)) return;
    currentBranch(s.cwd).then(b => { if (!closed && ledger.noteBranch(s.id, b)) store.save(); }, () => {});
  });
  hub.on("removed", ({ id }) => { lastStatus.delete(id); ledger.end(id); store.save(); });

  const publicSettings = () => {
    const { settings } = store.data;
    return {
      ...selectKeys(settings, [...DISPATCH_SETTINGS_KEYS, "enabled"]),
      team: teamSettings(store),
    };
  };

  let lastSettings = publicSettings();
  let lastModeProfiles = preferences.values.modeProfiles;
  async function publishSettings({ baseline = false, force = false } = {}) {
    const next = publicSettings();
    const changed = JSON.stringify(next) !== JSON.stringify(lastSettings);
    if (!changed && !force) return next;
    const teamChanged = JSON.stringify(next.team) !== JSON.stringify(lastSettings.team);
    const rolesChanged = JSON.stringify(next.team.roleModels) !== JSON.stringify(lastSettings.team.roleModels);
    lastSettings = next;
    broadcast("settings", next, { baseline });
    if (teamChanged) hub.leadCleanup.settingsChanged();
    if (rolesChanged) {
      broadcast("snapshot", await snapshot());
      broadcast("mode-profiles", await modeProfiles.get());
    }
    return next;
  }

  let settingsWrites = Promise.resolve();
  function updateSettings(patch) {
    const write = settingsWrites.then(() => saveSettings(patch));
    settingsWrites = write.catch(() => {});
    return write;
  }

  async function saveSettings({ team, guard, alerts }) {
    const { allowedPushBranches, ...sharedTeam } = team ?? {};
    const branches = allowedPushBranches === undefined ? undefined : await checkAllowedPushBranches(root, allowedPushBranches);
    const apply = current => {
      const next = { ...alerts };
      if (guard) next.guard = patchGuard(current.guard ?? {}, guard);
      if (Object.keys(sharedTeam).length) next.team = patchTeamSettings(current.team ?? {}, sharedTeam, { roles: ROLES, models });
      return next;
    };
    if (globalSettings) {
      if (guard || Object.keys(sharedTeam).length || Object.keys(alerts).length) await globalSettings.update(apply);
    } else {
      Object.assign(store.data.settings, apply(store.data.settings));
      store.save();
    }
    if (branches !== undefined) await store.flush({ allowedPushBranches: branches });
    return publishSettings({ baseline: !team && !guard && Object.keys(alerts).length > 0, force: true });
  }

  // Only a whole leading HOME becomes "~" (project.js `home()` undoes exactly that). A trailing slash on
  // HOME, or HOME as a mere prefix of another folder name, must not change the path.
  const tilde = p => {
    const h = (process.env.HOME || "").replace(/\/+$/, "");
    return h && (p === h || p.startsWith(h + "/")) ? "~" + p.slice(h.length) : p;
  };
  async function providerUsage() {
    const [openai, gemini] = await Promise.all([readAccountUsage("openai"), readAccountUsage("gemini")]);
    return { openai, gemini };
  }

  function boardSnapshotData() {
    return {
      project: { name: path.basename(root) },
      roles: effectiveRoles(ROLES, store, models), perms: PERMS, models, providers,
      limits: hub.currentLimits(), settings: publicSettings(),
      sessions: hub.sessions.map(s => hub.publicSession(s)),
      tasks: hub.publicTasks(),
      tickets: hub.tickets,
    };
  }

  async function snapshot(remote = false) {
    if (remote) return remoteBoardSnapshot(boardSnapshotData());
    const [branch, usageLimits] = await Promise.all([currentBranch(root), providerUsage()]);
    const state = boardSnapshotData();
    return {
      ...state,
      project: { ...state.project, path: tilde(root), branch },
      limits: { ...state.limits, ...usageLimits },
    };
  }

  async function providerLimits() {
    // Keep the guard's existing refresh cadence independent of the account usage shown in the UI.
    const [{ openai, gemini }] = await Promise.all([providerUsage(), hub.refreshCodex()]);
    const windows = usage => usage.windows.map(window => ({ ...window, label: window.label ?? "기간 미확인" }));
    return {
      ...hub.claudeProviderLimits(),
      openai: { ...openai, windows: windows(openai) },
      gemini: { ...gemini, windows: windows(gemini) },
    };
  }

  function usage() {
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const day = new Date(Date.now() - i * 864e5).toLocaleDateString("sv-SE");
      days.push({ day, ...(store.data.daily[day] || { cost: 0, models: {}, roles: {} }) });
    }
    return { days };
  }

  // The identity endpoint stays local so peer lookups never recurse.
  function projectCounts() {
    let sessionCount = 0;
    let waitingCount = 0;
    for (const s of hub.sessions) {
      if (isOpenStatus(s.status)) sessionCount++;
      if (sessionState(s) === "waiting" || (hub.live.get(s.id)?.perms.size ?? 0) > 0) waitingCount++;
    }
    return { sessionCount, waitingCount };
  }
  const projects = async (connection = false) => [{
    port: hub.port, name: path.basename(root), path: tilde(root), current: true, ...projectCounts(),
    ...(connection && await registeredIdentity(root, hub.port, connectionIdentity)),
  }];
  const serviceProjects = (sourcePort) => listServiceProjects({
    root,
    port: hub.port,
    connectionIdentity, sourcePort,
    ...projectCounts(),
    // Loaded inside the lookup so a slow settings read stays within its deadline.
    workspaces: async () => (await userDefaults.current()).workspaces ?? [],
  });

  // Shared harness profiles per mode (#748).
  const isConnected = provider => !!providers[provider]?.connected;
  const storedProfiles = async () => readStored((await preferences.current()).modeProfiles);
  const modeProfiles = {
    async get() {
      return { ...profileGrid({ stored: await storedProfiles(), models, isConnected, roleModels: teamSettings(store).roleModels }), error: preferences.status().error };
    },
    async put(body) {
      await preferences.update(current => ({ modeProfiles: patchProfiles(readStored(current.modeProfiles), body, models) }));
      lastModeProfiles = preferences.values.modeProfiles;
      const out = await modeProfiles.get();
      broadcast("mode-profiles", out);
      return out;
    },
    /** What team creation calls (PR2): the profile for `role` in `mode`, with a fallback note. */
    async resolve(mode, role, { perm } = {}) {
      return resolveProfile({ mode, role, stored: await storedProfiles(), models, isConnected, roleModel: teamSettings(store).roleModels[role], perm });
    },
  };

  hub.resolveProfile = (mode, role, opts) => modeProfiles.resolve(mode, role, opts);

  const d = {
    modeProfiles,
    root, store, hub, ledger, models, broadcast, snapshot, boardSnapshotData, usage, projects, serviceProjects, connectionIdentity, updateSettings,
    readAccountUsage, providerLimits,
    providers: () => providers, refreshProviders, setEnabled, refreshGeminiModels,
    // The logged-in account email per provider for 설정 > 모델 연결 (#1023). Claude only: Codex and agy print none
    // without reading their credential files. The CLI is asked only once a status check found it logged in, so no
    // CLI starts before the user connects a provider. Memory only, never stored or logged.
    accounts: async () => ({ claude: providers.claude?.cliLoggedIn ? await dep.claudeAccount() : null, openai: null, gemini: null }),
    login: dep.login, logout: dep.logout, cancelLogin: dep.cancelLogin, loginWithKey: dep.loginWithKey,
    // PR number, state and CI rollup per branch through `gh` (pr-status.js); off per workspace, cached 30s.
    prStatus: dep.prStatus ?? createPrStatus({ workspaceDir, cwd: root, prDefault: async () => (await preferences.current()).prStatus ?? true }),
    // Open issues with the PRs on them through `gh` (issues.js, #776); same switch as PR tracking, cached 60s.
    issues: dep.issues ?? createIssueList({ workspaceDir, cwd: root, prDefault: async () => (await preferences.current()).prStatus ?? true }),
    // One accounts-summary comment per PR through `gh api` (pr-comment.js, #756); same switch, never reads bodies.
    postAccounts: dep.postAccounts ?? createAccountsComment({ workspaceDir, cwd: root, prDefault: async () => (await preferences.current()).prStatus ?? true }),
  };
  // Session branches with ahead/behind, last commit, dirty flag and PR phase (#792); cached 3s.
  d.liveBranches = dep.liveBranches ?? createLiveBranches({ root, sessions: () => hub.sessions, prStatus: d.prStatus });
  // Commit tree of the integration branch and those session branches (#877); cached 3s.
  d.branchTree = dep.branchTree ?? createBranchTree({ root, liveBranches: d.liveBranches });

  const timers = [];
  // Each timer is guarded on its own: a Hub error must not stop the server or the drawing routes.
  const every = (ms, name, fn) => timers.push(setInterval(async () => {
    try { await fn(); } catch (e) { console.error(`dispatch ${name}:`, e.code ?? e.name); }
  }, ms));

  return {
    ...d,
    routes: routeTable(d).map(adapt),
    /** Runs once the server listens (the Hub needs the port for MCP and hook URLs). */
    async listening() {
      let checkingCwds = false;
      const checkCwds = async () => {
        if (checkingCwds) return;
        checkingCwds = true;
        try { await refreshSessionCwds(hub); } finally { checkingCwds = false; }
      };
      if (globalSettings) every(1000, "settings", async () => {
        await publishSettings({ baseline: true });
        const current = preferences.currentSync().modeProfiles;
        if (JSON.stringify(current) !== JSON.stringify(lastModeProfiles)) {
          lastModeProfiles = current;
          broadcast("mode-profiles", await modeProfiles.get());
        }
      });
      every(5_000, "session cwd", checkCwds);
      checkCwds().catch(e => console.error("dispatch session cwd:", e.code ?? e.name));
      every(30_000, "teams", () => {
        hub.checkTeams();
        hub.leadCleanup.reconcile();
      });
      hub.leadCleanup.reconcile();
      // Burn rates are per 30 minutes of wall time; recompute them even when no session event arrives.
      every(60_000, "burn", () => hub.refreshBurn());
      // Another server may have written newer limits; the Hub broadcasts a "limits" event when it did.
      every(5_000, "limits", () => limits.refresh());
      every(5_000, "Claude usage", pollClaude);
      // Tasks whose work already landed move to done (#930): once now (clears what piled up), then every minute.
      const autoClose = () => hub.autoCloseTasks(d.issues);
      every(60_000, "auto-close", autoClose);
      autoClose().catch(e => console.error("dispatch auto-close:", e.code ?? e.name));
      if (anyEnabled()) await refreshProviders({ baseline: true }).catch(e => console.error("dispatch providers:", e.code ?? e.name));
      try { hub.resumeInterrupted(); } catch (e) { console.error("dispatch resume:", e.code ?? e.name); }
    },
    async close() {
      closed = true;
      hub.leadCleanup.stop();
      // A running CLI login must not outlive the server (it could still log the CLI in).
      await Promise.all(PROVIDER_IDS.map(id => Promise.resolve(dep.cancelLogin(id)).catch(() => {})));
      for (const t of timers) clearInterval(t);
      hub.stopAll();
      await store.close().catch(() => {});
    },
  };
}

/** Drawing module entry (server/modules.js). `deps` is for tests; ctx.spawnCli replaces the CLI seam. */
export async function setup(ctx, deps = {}) {
  let status = { enabled: false, reason: "no-workspace" };
  const statusRoute = { method: "GET", path: "/api/dispatch", handler: (req, res) => sendStatus(res, status) };
  const off = (reason, port = null) => {
    status = { enabled: false, reason, message: OFF_MESSAGES[reason], ...(port ? { port } : {}) };
    console.log(`Dispatch off: ${reason}${port ? ` (port ${port})` : ""}`);
    return { routes: [statusRoute], status: () => status };
  };

  const found = await findProject(ctx.workspaceDir);
  if (!found.root) return off(found.reason);
  // Takes the project lock; the Atelier days' .atelier/ is copied to .dispatch/ here once no session needs it.
  const claim = await claimState(found.root);
  if (!claim.ok) return off(claim.reason, claim.port);
  let d;
  try {
    const topFolders = async () => (await ctx.modules.workspace?.topFolders?.()) ?? [];
    const { defaults, settings } = ctx.modules.userDefaults ?? {};
    d = await createDispatch({
      root: found.root, layout: claim.layout, workspaceDir: ctx.workspaceDir, broadcast: ctx.hub.broadcast, port: () => ctx.port,
      connectionIdentity: ctx.projectMode ? createConnectionIdentity() : null,
      deps: { topFolders, userDefaults: defaults, globalSettings: settings?.file ? settings : undefined, ...deps, ...(ctx.spawnCli && !deps.spawnCli && { spawnCli: ctx.spawnCli }) },
    });
  } catch (e) {
    await claim.lock.release();
    throw e;
  }
  status = { enabled: true };
  // Each new SSE client gets the Dispatch snapshot first, as the standalone server sent it.
  ctx.hub.onAttach(async (sendTo, filtered) => sendTo("snapshot", filtered ? d.boardSnapshotData() : await d.snapshot()));
  return {
    ...d,
    // The git project this server runs agents for; /api/info names it by folder (server/app.js projectName).
    projectRoot: found.root,
    routes: [statusRoute, ...d.routes],
    status: () => status,
    async listening() {
      // d.listening() first: it starts the timers synchronously, so a close() that comes while the
      // lock is being written still finds and clears them.
      const started = d.listening();
      await claim.lock.setPort(ctx.port).catch(e => console.error("dispatch lock:", e.code ?? e.name));
      await started;
    },
    async close() {
      await d.close();
      await claim.lock.release();
    },
    releaseSync: () => claim.lock.releaseSync(),
  };
}

function sendStatus(res, body) {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
