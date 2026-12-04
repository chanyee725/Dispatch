interface AssignmentSession {
  id: string;
  name: string;
  status: string;
  canSpawn?: boolean;
  parent?: string | null;
  folder?: string | null;
  _killed?: boolean;
}

interface Assignment {
  lead?: string | null;
  owner?: string | null;
  ownerId?: string | null;
  folder?: string | null;
}

const isLive = (session: AssignmentSession) =>
  !session._killed && session.status !== 'done' && session.status !== 'error';
const ownerReference = (owner: unknown) => typeof owner === 'string' ? owner.trim() : '';

export function resolveTaskLead(task: Assignment, sessions: readonly AssignmentSession[]): AssignmentSession | null {
  const lead = sessions.find(session => session.id === task.lead);
  if (!lead?.canSpawn || !isLive(lead)) return null;
  if (task.folder !== undefined && task.folder !== lead.folder) return null;
  return lead;
}

export function resolveTaskOwner(task: Assignment, sessions: readonly AssignmentSession[]): AssignmentSession | null {
  const reference = task.ownerId === undefined ? ownerReference(task.owner) : task.ownerId;
  if (!reference) return null;
  const lead = resolveTaskLead(task, sessions);
  if (!lead) return null;

  const onTeam = (session: AssignmentSession) =>
    isLive(session) && (session.id === lead.id || session.parent === lead.id);
  const inProject = (session: AssignmentSession) => session.folder === lead.folder;
  const byId = sessions.find(session => session.id === reference);
  if (byId) return onTeam(byId) && inProject(byId) ? byId : null;
  if (task.ownerId !== undefined) return null;

  // Older callers include the role after the name, e.g. "Juno(구현자)".
  const name = ownerName(reference);
  const matches = sessions.filter(session => onTeam(session) && inProject(session) && session.name === name);
  const [owner] = matches;
  return matches.length === 1 ? owner ?? null : null;
}

const ownerName = (reference: string) => reference.split(/[\s(·,/]/)[0];

/** Resolve a stored session reference for display, including cards saved with a name. */
export function taskSessionByReference<T extends Pick<AssignmentSession, 'id' | 'name'>>(
  reference: string | null | undefined, sessions: readonly T[],
): T | undefined {
  if (!reference?.trim()) return undefined;
  const value = reference.trim();
  const byId = sessions.find(session => session.id === value);
  if (byId) return byId;
  const exact = sessions.filter(session => session.name === value);
  const matches = exact.length ? exact : sessions.filter(session => session.name === ownerName(value));
  return matches.length === 1 ? matches[0] : undefined;
}

/** A surviving teammate may still be opened from a retained card. */
export function survivingTaskOwner(task: Assignment, sessions: readonly AssignmentSession[]): AssignmentSession | null {
  if (!task.lead || task.folder === undefined) return null;
  const lead = sessions.find(session => session.id === task.lead);
  if (lead && (isLive(lead) || lead.folder !== task.folder)) return null;
  const teammates = sessions.filter(session => session.parent === task.lead && session.folder === task.folder && isLive(session));
  return (task.ownerId === undefined
    ? taskSessionByReference(task.owner, teammates)
    : teammates.find(session => session.id === task.ownerId)) ?? null;
}

/** The unambiguous member of a different live team named by a legacy card. */
export function conflictingTaskOwner(task: Assignment, sessions: readonly AssignmentSession[]): AssignmentSession | null {
  const reference = task.ownerId ?? ownerReference(task.owner);
  if (!reference) return null;
  const lead = resolveTaskLead(task, sessions);
  if (!lead) return null;
  const byId = sessions.find(session => session.id === reference);
  const matches = byId ? [byId] : task.ownerId ? [] : sessions.filter(session => session.name === ownerName(reference));
  const local = matches.filter(session => isLive(session) && session.folder === lead.folder);
  const [owner] = local;
  if (local.length !== 1 || !owner?.parent || owner.parent === lead.id) return null;
  const actualLead = resolveTaskLead({ lead: owner.parent, folder: lead.folder }, sessions);
  return actualLead ? owner : null;
}
