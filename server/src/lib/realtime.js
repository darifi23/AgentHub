// Phase 4 — real-time agent status over Socket.IO. Authenticated
// clients join only their own org room (membership verified in DB, not
// just the JWT claim). Every emit comes from a real DB transition via
// setAgentStatus / emitAgentStatus — there is no artificial activity.
import { Server } from 'socket.io';
import { prisma } from './prisma.js';
import { COOKIE, verifyToken } from '../middleware/auth.js';
import { getOfficeSnapshot } from './office.js';

let io = null;
const roomFor = (organizationId) => `org:${organizationId}`;

export function attachRealtime(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(','),
      credentials: true,
    },
  });
  io.use(async (socket, next) => {
    try {
      const cookie = socket.handshake.headers.cookie || '';
      const match = cookie.split(';').map((s) => s.trim())
        .find((s) => s.startsWith(`${COOKIE}=`));
      const token = socket.handshake.auth?.token
        || (match ? decodeURIComponent(match.slice(COOKIE.length + 1)) : null);
      if (!token) return next(new Error('unauthenticated'));
      const payload = verifyToken(token);
      const membership = await prisma.membership.findUnique({
        where: {
          userId_organizationId: { userId: payload.sub, organizationId: payload.org },
        },
      });
      if (!membership) return next(new Error('unauthenticated'));
      socket.data.userId = membership.userId;
      socket.data.organizationId = membership.organizationId;
      return next();
    } catch {
      return next(new Error('unauthenticated'));
    }
  });
  io.on('connection', async (socket) => {
    const { organizationId } = socket.data;
    socket.join(roomFor(organizationId));
    socket.emit('connected', { organizationId });
    // Resync snapshot straight from the DB on every (re)connect.
    try {
      socket.emit('office:snapshot', await getOfficeSnapshot(organizationId));
    } catch { /* client can still refetch GET /office */ }
    socket.on('office:resync', async () => {
      try {
        socket.emit('office:snapshot', await getOfficeSnapshot(organizationId));
      } catch { /* ignore; HTTP snapshot remains available */ }
    });
  });
  return io;
}

export function getIo() { return io; }

// Emit one real transition to the agent's org room only. `activity` is
// a code naming the actual operation (chat, playground, created,
// duplicated, archived, restored, template_created, updated).
export function emitAgentStatus({
  organizationId, agentId, status, activity = null, isArchived = false,
}) {
  if (!io || !organizationId || !agentId) return;
  const working = ['THINKING', 'WORKING'].includes(status);
  io.to(roomFor(organizationId)).emit('agent:status', {
    agentId,
    status,
    activity,
    isArchived,
    currentActivity: working ? activity : null,
    timestamp: new Date().toISOString(),
  });
}

export function emitTeamUpdated(organizationId, teamId, activity) {
  if (!io || !organizationId) return;
  io.to(roomFor(organizationId)).emit('team:updated', {
    teamId: teamId ?? null,
    activity,
    timestamp: new Date().toISOString(),
  });
}

// Persist a status transition (currentActivity only while executing)
// and broadcast it. Returns the updated row, or null if the agent is
// gone. Callers that need an atomic claim keep their updateMany and
// call emitAgentStatus directly after it succeeds.
export async function setAgentStatus(agentId, organizationId, status, activity = null) {
  const working = ['THINKING', 'WORKING'].includes(status);
  const agent = await prisma.agent.update({
    where: { id: agentId },
    data: { status, currentActivity: working ? activity : null },
  }).catch(() => null);
  if (agent) {
    emitAgentStatus({
      organizationId: organizationId || agent.organizationId,
      agentId, status, activity, isArchived: agent.isArchived,
    });
  }
  return agent;
}

// Phase 5 — orchestration events. Same org-room isolation as agent
// status; payloads carry ids/status only, clients refetch detail.
export function emitOrgEvent(organizationId, event, payload) {
  if (!io || !organizationId) return;
  io.to(roomFor(organizationId)).emit(event, {
    ...payload, timestamp: new Date().toISOString(),
  });
}
export function emitTaskUpdated(organizationId, task) {
  emitOrgEvent(organizationId, 'task:updated', {
    taskId: task.id, executionId: task.executionId ?? null,
    status: task.status, agentId: task.assignedAgentId ?? null,
  });
}
export function emitExecutionUpdated(organizationId, execution) {
  emitOrgEvent(organizationId, 'execution:updated', {
    executionId: execution.id, status: execution.status, mode: execution.mode,
  });
}
