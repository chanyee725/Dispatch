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
  folder?: string | null;
}

const isLive = (session: AssignmentSession) =>
  !session._killed && session.status !== 'done' && session.status !== 'error';

export function resolveTaskLead(task: Assignment, sessions: readonly AssignmentSession[]): AssignmentSession | null {
  const lead = sessions.find(session => session.id === task.lead);
  if (!lead?.canSpawn || !isLive(lead)) return null;
  if (task.folder !== undefined && task.folder !== lead.folder) return null;
  return lead;
}

export function resolveTaskOwner(task: Assignment, sessions: readonly AssignmentSession[]): AssignmentSession | null {
  const lead = resolveTaskLead(task, sessions);
  const reference = typeof task.owner === 'string' ? task.owner.trim() : '';
  if (!lead || !reference) return null;

  const onTeam = (session: AssignmentSession) =>
    isLive(session) && (session.id === lead.id || session.parent === lead.id);
  const inProject = (session: AssignmentSession) => session.folder === lead.folder;
  const byId = sessions.find(session => session.id === reference);
  if (byId) return onTeam(byId) && inProject(byId) ? byId : null;

  // Older callers include the role after the name, e.g. "Juno(구현자)".
  const name = reference.split(/[\s(·,/]/)[0];
  const matches = sessions.filter(session => onTeam(session) && session.name === name);
  const [owner] = matches;
  return matches.length === 1 && owner && inProject(owner) ? owner : null;
}
