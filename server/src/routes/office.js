// Phase 4 — Virtual Office snapshot + team (department) management.
// Org-scoped throughout; cross-org ids return 404. Writes are MEMBER+,
// reads are any org member. Team changes broadcast `team:updated` to
// the org room so open offices resync from the DB.
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getOfficeSnapshot, listTeams, getTeam } from '../lib/office.js';
import { emitTeamUpdated } from '../lib/realtime.js';
import { assertWithinLimit } from '../lib/plans.js';

const router = Router();
router.use(requireAuth);
const members = requireRole('OWNER', 'ADMIN', 'MEMBER');
const orgId = (req) => req.organization.id;

class OfficeError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message); this.code = code; this.httpStatus = httpStatus;
  }
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) {
    if (err instanceof OfficeError) {
      return res.status(err.httpStatus).json({ error: { code: err.code, message: err.message } });
    }
    return next(err);
  }
};

async function audit(req, action, team, metadata = {}) {
  await prisma.auditLog.create({
    data: {
      organizationId: orgId(req), userId: req.user.id, action,
      entity: 'Team', entityId: team?.id ?? null,
      metadata: { name: team?.name, ...metadata },
    },
  }).catch(() => {});
}

async function loadTeam(req, id = req.params.id) {
  const team = await prisma.team.findFirst({ where: { id, organizationId: orgId(req) } });
  if (!team) throw new OfficeError('NOT_FOUND', 'Team not found in your organization', 404);
  return team;
}
async function loadOrgAgent(req, agentId) {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, organizationId: orgId(req) },
  });
  if (!agent) throw new OfficeError('NOT_FOUND', 'Agent not found in your organization', 404);
  return agent;
}
// Leader must be a current member of the team (checked in DB).
async function validateLeader(req, teamId, leaderAgentId) {
  if (leaderAgentId === null || leaderAgentId === undefined) return null;
  await loadOrgAgent(req, leaderAgentId);
  const membership = await prisma.teamMember.findUnique({
    where: { teamId_agentId: { teamId, agentId: leaderAgentId } },
  });
  if (!membership) {
    throw new OfficeError('LEADER_NOT_MEMBER',
      'The team leader must be a member of the team. Add the agent first.', 409);
  }
  return leaderAgentId;
}

// ---------- office snapshot ----------
router.get('/office', wrap(async (req, res) => {
  const q = z.object({ includeArchived: z.enum(['true', 'false']).optional() })
    .strict().parse(req.query);
  res.json(await getOfficeSnapshot(orgId(req), {
    includeArchived: q.includeArchived === 'true',
  }));
}));

// ---------- teams ----------
const teamFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).default(''),
  instructions: z.string().max(5000).default(''),
};
const createTeamSchema = z.object({
  ...teamFields,
  memberAgentIds: z.array(z.string().uuid()).max(100).default([]),
  leaderAgentId: z.string().uuid().nullable().optional(),
}).strict();
const patchTeamSchema = z.object({
  name: teamFields.name.optional(),
  description: z.string().max(1000).optional(),
  instructions: z.string().max(5000).optional(),
  leaderAgentId: z.string().uuid().nullable().optional(),
}).strict().refine((d) => Object.keys(d).length > 0, { message: 'Nothing to update' });

router.get('/teams', wrap(async (req, res) => {
  res.json({ teams: await listTeams(orgId(req)) });
}));

router.post('/teams', members, wrap(async (req, res) => {
  const data = createTeamSchema.parse(req.body);
  await assertWithinLimit(orgId(req), 'teams', 1); // Phase 8 plan limit
  const memberIds = [...new Set(data.memberAgentIds)];
  for (const agentId of memberIds) {
    const agent = await loadOrgAgent(req, agentId);
    if (agent.isArchived) {
      throw new OfficeError('AGENT_ARCHIVED',
        `Agent "${agent.name}" is archived and cannot join a team. Restore it first.`, 409);
    }
  }
  if (data.leaderAgentId && !memberIds.includes(data.leaderAgentId)) {
    throw new OfficeError('LEADER_NOT_MEMBER',
      'The team leader must be a member of the team. Include them in memberAgentIds.', 409);
  }
  const team = await prisma.$transaction(async (tx) => {
    const created = await tx.team.create({
      data: {
        organizationId: orgId(req), name: data.name,
        description: data.description, instructions: data.instructions,
        leaderAgentId: data.leaderAgentId ?? null,
      },
    });
    for (const agentId of memberIds) {
      await tx.teamMember.create({ data: { teamId: created.id, agentId } });
    }
    return created;
  });
  await audit(req, 'team.created', team, { memberCount: memberIds.length });
  emitTeamUpdated(orgId(req), team.id, 'team.created');
  res.status(201).json({ team: await getTeam(orgId(req), team.id) });
}));

router.get('/teams/:id', wrap(async (req, res) => {
  const team = await getTeam(orgId(req), req.params.id);
  if (!team) throw new OfficeError('NOT_FOUND', 'Team not found in your organization', 404);
  res.json({ team });
}));

router.patch('/teams/:id', members, wrap(async (req, res) => {
  const team = await loadTeam(req);
  const patch = patchTeamSchema.parse(req.body);
  if ('leaderAgentId' in patch) {
    patch.leaderAgentId = await validateLeader(req, team.id, patch.leaderAgentId);
  }
  const updated = await prisma.team.update({ where: { id: team.id }, data: patch });
  await audit(req, 'team.updated', updated);
  emitTeamUpdated(orgId(req), team.id, 'team.updated');
  res.json({ team: await getTeam(orgId(req), team.id) });
}));

router.delete('/teams/:id', members, wrap(async (req, res) => {
  const team = await loadTeam(req);
  await prisma.team.delete({ where: { id: team.id } });
  await audit(req, 'team.deleted', team);
  emitTeamUpdated(orgId(req), team.id, 'team.deleted');
  res.json({ ok: true });
}));

router.post('/teams/:id/members', members, wrap(async (req, res) => {
  const team = await loadTeam(req);
  const data = z.object({
    agentId: z.string().uuid(),
    roleInTeam: z.string().trim().min(1).max(60).default('member'),
  }).strict().parse(req.body);
  const agent = await loadOrgAgent(req, data.agentId);
  if (agent.isArchived) {
    throw new OfficeError('AGENT_ARCHIVED',
      'This agent is archived and cannot join a team. Restore it first.', 409);
  }
  const existing = await prisma.teamMember.findUnique({
    where: { teamId_agentId: { teamId: team.id, agentId: agent.id } },
  });
  if (existing) {
    throw new OfficeError('ALREADY_MEMBER', 'This agent is already a member of the team.', 409);
  }
  await prisma.teamMember.create({
    data: { teamId: team.id, agentId: agent.id, roleInTeam: data.roleInTeam },
  });
  await audit(req, 'team.member_added', team, { agentId: agent.id, agentName: agent.name });
  emitTeamUpdated(orgId(req), team.id, 'team.member_added');
  res.status(201).json({ team: await getTeam(orgId(req), team.id) });
}));

router.delete('/teams/:id/members/:agentId', members, wrap(async (req, res) => {
  const team = await loadTeam(req);
  const membership = await prisma.teamMember.findUnique({
    where: { teamId_agentId: { teamId: team.id, agentId: req.params.agentId } },
  });
  if (!membership) throw new OfficeError('NOT_FOUND', 'This agent is not a member of the team', 404);
  await prisma.$transaction(async (tx) => {
    await tx.teamMember.delete({ where: { id: membership.id } });
    // Removing the leader clears the leadership — never a dangling leader.
    if (team.leaderAgentId === req.params.agentId) {
      await tx.team.update({ where: { id: team.id }, data: { leaderAgentId: null } });
    }
  });
  await audit(req, 'team.member_removed', team, { agentId: req.params.agentId });
  emitTeamUpdated(orgId(req), team.id, 'team.member_removed');
  res.json({ team: await getTeam(orgId(req), team.id) });
}));

router.put('/teams/:id/leader', members, wrap(async (req, res) => {
  const team = await loadTeam(req);
  const data = z.object({ leaderAgentId: z.string().uuid().nullable() }).strict().parse(req.body);
  const leaderAgentId = await validateLeader(req, team.id, data.leaderAgentId);
  const updated = await prisma.team.update({
    where: { id: team.id }, data: { leaderAgentId },
  });
  await audit(req, 'team.leader_changed', updated, { leaderAgentId });
  emitTeamUpdated(orgId(req), team.id, 'team.leader_changed');
  res.json({ team: await getTeam(orgId(req), team.id) });
}));

export default router;
