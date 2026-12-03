import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { DEPLOYMENTS, stateLayout } from './paths.js';
import { findProject } from './project.js';

export const NOTIFICATION_KEYS = ['osNotifications', 'workStartNotifications', 'workEndNotifications'];
export const DISPATCH_SETTINGS_KEYS = [...NOTIFICATION_KEYS, 'team', 'guard'];
export const SHARED_KEYS = [...DISPATCH_SETTINGS_KEYS, 'theme', 'prStatus', 'modeProfiles', 'accountLabels'];

export const selectKeys = (obj, keys) => Object.fromEntries(
  keys.filter((key) => Object.hasOwn(obj, key)).map((key) => [key, obj[key]]),
);

async function readProjectSettings(root, legacy, readValues) {
  const { dir, stateFile } = stateLayout(root, { legacy });
  let file;
  try {
    if (!(await lstat(dir)).isDirectory()) return null;
    file = await open(stateFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) return null;
    const raw = JSON.parse(await file.readFile('utf8'))?.settings;
    const values = selectKeys(readValues(raw ?? {}).values, DISPATCH_SETTINGS_KEYS);
    // The parser can keep an empty group after filtering project-only or invalid fields.
    for (const [key, nested] of [['team', 'roleModels'], ['guard', 'openai']]) {
      const group = values[key];
      if (!group) continue;
      if (group[nested] && !Object.keys(group[nested]).length) delete group[nested];
      if (!Object.keys(group).length) delete values[key];
    }
    if (!Object.keys(values).length) return null;
    const source = createHash('sha256').update(root).digest('hex').slice(0, 12);
    return { source: `project ${source} ${legacy ? '.atelier' : '.dispatch'}/state.json`, mtime: stat.mtimeNs, values };
  } catch {
    return null;
  } finally {
    await file?.close();
  }
}

export async function seedSettings(workspaceDir, defaults, { expandHome, readValues }) {
  const known = [workspaceDir, defaults.workspace, defaults.lastWorkspace, ...(defaults.workspaces ?? []).map((w) => w.path), ...DEPLOYMENTS];
  const dirs = [...new Set(known.filter(Boolean).map((p) => expandHome(p)).filter(isAbsolute))];
  const projects = await Promise.all(dirs.map((dir) => findProject(dir)));
  const roots = [...new Set(projects.map((project) => project.root).filter(Boolean))].sort();
  // Stable sorting keeps path order on ties, with Dispatch ahead of Atelier within one project.
  const candidates = (await Promise.all(roots.flatMap((root) => [
    readProjectSettings(root, false, readValues),
    readProjectSettings(root, true, readValues),
  ])))
    .filter(Boolean)
    .sort((a, b) => a.mtime === b.mtime ? 0 : a.mtime > b.mtime ? -1 : 1);
  const [winner, ...discarded] = candidates;
  const picked = winner?.values ?? {};
  const user = selectKeys(defaults, SHARED_KEYS);
  const values = { ...picked, ...user };
  if (picked.team && user.team) {
    values.team = { ...picked.team, ...user.team };
    if (picked.team.roleModels && user.team.roleModels) values.team.roleModels = { ...picked.team.roleModels, ...user.team.roleModels };
  }
  if (picked.guard && user.guard) {
    values.guard = { ...picked.guard, ...user.guard };
    if (picked.guard.openai && user.guard.openai) values.guard.openai = { ...picked.guard.openai, ...user.guard.openai };
  }
  return {
    values,
    afterWrite() {
      for (const { source, values } of discarded) console.warn(`Dispatch settings migration discarded ${Object.keys(values).join(', ')} from ${source}`);
      if (!winner) return;
      const overridden = Object.keys(picked).filter((key) => Object.hasOwn(user, key));
      if (overridden.length) console.warn(`Dispatch settings migration applied drawing.json overrides to ${overridden.join(', ')} from ${winner.source}`);
    },
  };
}
