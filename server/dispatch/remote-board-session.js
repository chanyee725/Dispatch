import { selectKeys } from "./settings-migration.js";

// Shared by remote board snapshots, updates, and HTTP responses that embed a public session.
const BOARD_SESSION_KEYS = [
  "id", "n", "name", "role", "roleName", "color", "provider", "model", "modelLabel", "effort", "perm", "canSpawn",
  "branch", "parent", "folder", "issue", "task",
  "status", "state", "stateSince", "startedAt", "updatedAt", "activity", "attention", "stall", "stuck",
  "waitingTeammate", "leadInboxCount", "pending", "questionPending", "ask", "asksUser", "turns",
  "turnStartedAt", "turnTokensBase", "ctx", "ctxWindow", "usage", "cost", "burn", "burnWarn",
];

export const remoteBoardSession = session => selectKeys(session, BOARD_SESSION_KEYS);
