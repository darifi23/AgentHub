// Phase 4 — Virtual Office data: one honest snapshot of the org's
// agents and teams, computed from real DB rows only. currentActivity is
// exposed only while an agent is actually THINKING/WORKING; usage cost is
// null when any record's cost is unknown (a partial sum would lie).
import { prisma } from './prisma.js';

export const AGENT_STATUSES = ['AVAILABLE', 'THINKING', 'WORKING', 'WAITING',
  'REVIEWING', 'COMPLETED', 'FAILED', 'OFFLINE'];

const teamInclude = {
  leader: { select: { id: true, name: true, role: true, avatar: true, status: true } },
  members: {
    include: {
      agent: {
        select: {
          id: true, name: true, role: true, category: true, avatar: true,
          status: true, isArchived: true, currentActivity: true,
        },
      },
    },
    orderBy: { createdAt: 'asc' },
  },
};

export function publicTeam(team) {
  const statusSummary = Object.fromEntries(AGENT_STATUSES.map((s) => [s, 0]));
  for (const m of team.members) {
    if (statusSummary[m.agent.status] !== undefined) statusSummary[m.agent.status] += 1;
  }
  return {
    id: team.id,
    name: team.name,
    description: team.description,
    instructions: team.instructions,
    permissions: team.permissions,
    leaderAgentId: team.leaderAgentId,
    leader: team.leader,
    memberCount: team.members.length,
    statusSummary,
    members: team.members.map((m) => ({
      agentId: m.agentId,
      roleInTeam: m.roleInTeam,
      isLeader: team.leaderAgentId === m.agentId,
      agent: {
        ...m.agent,
        currentActivity: ['THINKING', 'WORKING'].includes(m.agent.status)
          ? m.agent.currentActivity : null,
      },
      joinedAt: m.createdAt,
    })),
    createdAt: team.createdAt,
    updatedAt: team.updatedAt,
  };
}

export async function listTeams(organizationId) {
  const teams = await prisma.team.findMany({
    where: { organizationId }, include: teamInclude, orderBy: { createdAt: 'asc' },
  });
  return teams.map(publicTeam);
}

export async function getTeam(organizationId, teamId) {
  const team = await prisma.team.findFirst({
    where: { id: teamId, organizationId }, include: teamInclude,
  });
  return team ? publicTeam(team) : null;
}

// Effective provider/model label for an agent, mirroring gateway
// resolution: agent assignment first, else the org default (model
// default only applies when the provider matches, as in the gateway).
function effectiveAssignment(agent, org) {
  const provider = agent.provider
    ? { ...agent.provider, source: 'agent' }
    : org.defaultProvider
      ? { ...org.defaultProvider, source: 'organization-default' }
      : null;
  let model = null;
  if (agent.model) model = { ...agent.model, source: 'agent' };
  else if (provider && org.defaultProviderId === provider.id && org.defaultModel) {
    model = { ...org.defaultModel, source: 'organization-default' };
  }
  return { provider, model };
}

export async function getOfficeSnapshot(organizationId, { includeArchived = false } = {}) {
  const [org, agents, teams] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: organizationId },
      include: {
        defaultProvider: { select: { id: true, slug: true, name: true } },
        defaultModel: { select: { id: true, slug: true, name: true } },
      },
    }),
    prisma.agent.findMany({
      where: { organizationId, ...(includeArchived ? {} : { isArchived: false }) },
      include: {
        provider: { select: { id: true, slug: true, name: true } },
        model: { select: { id: true, slug: true, name: true } },
        teamMemberships: {
          include: { team: { select: { id: true, name: true, leaderAgentId: true } } },
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
    listTeams(organizationId),
  ]);

  const agentIds = agents.map((a) => a.id);
  const [usageByAgent, lastUsage, lastConversation] = agentIds.length ? await Promise.all([
    prisma.usageRecord.groupBy({
      by: ['agentId'],
      where: { organizationId, agentId: { in: agentIds } },
      _count: { _all: true },
      _sum: { inputTokens: true, outputTokens: true, estimatedCost: true },
    }),
    prisma.usageRecord.groupBy({
      by: ['agentId'],
      where: { organizationId, agentId: { in: agentIds } },
      _max: { createdAt: true },
    }),
    prisma.conversation.groupBy({
      by: ['agentId'],
      where: { organizationId, agentId: { in: agentIds } },
      _max: { updatedAt: true },
    }),
  ]) : [[], [], []];
  // Success/failure split + unknown-cost counts need their own groupings;
  // groupBy cannot do conditional aggregates.
  const [successByAgent, unknownCostByAgent] = agentIds.length ? await Promise.all([
    prisma.usageRecord.groupBy({
      by: ['agentId'],
      where: { organizationId, agentId: { in: agentIds }, success: true },
      _count: { _all: true },
    }),
    prisma.usageRecord.groupBy({
      by: ['agentId'],
      where: { organizationId, agentId: { in: agentIds }, estimatedCost: null },
      _count: { _all: true },
    }),
  ]) : [[], []];

  const usageMap = new Map(usageByAgent.map((u) => [u.agentId, u]));
  const successMap = new Map(successByAgent.map((u) => [u.agentId, u._count._all]));
  const unknownMap = new Map(unknownCostByAgent.map((u) => [u.agentId, u._count._all]));
  const lastUsageMap = new Map(lastUsage.map((u) => [u.agentId, u._max.createdAt]));
  const lastConvMap = new Map(lastConversation.map((u) => [u.agentId, u._max.updatedAt]));

  const publicAgents = agents.map((agent) => {
    const usage = usageMap.get(agent.id);
    const calls = usage?._count._all ?? 0;
    const successes = successMap.get(agent.id) ?? 0;
    const unknownCostRecords = unknownMap.get(agent.id) ?? 0;
    const knownCost = usage?._sum.estimatedCost == null
      ? null : Number(usage._sum.estimatedCost);
    const lastActivityAt = [lastUsageMap.get(agent.id), lastConvMap.get(agent.id)]
      .filter(Boolean).sort((a, b) => b - a)[0] ?? null;
    const working = ['THINKING', 'WORKING'].includes(agent.status);
    return {
      id: agent.id,
      name: agent.name,
      role: agent.role,
      category: agent.category,
      description: agent.description,
      avatar: agent.avatar,
      status: agent.status,
      isArchived: agent.isArchived,
      // Only while actually executing; otherwise null, never invented.
      currentActivity: working ? agent.currentActivity : null,
      ...effectiveAssignment(agent, org),
      teams: agent.teamMemberships.map((m) => ({
        id: m.team.id,
        name: m.team.name,
        roleInTeam: m.roleInTeam,
        isLeader: m.team.leaderAgentId === agent.id,
      })),
      lastActivityAt,
      usage: {
        calls,
        successes,
        failures: calls - successes,
        successRate: calls === 0 ? null : successes / calls,
        inputTokens: usage?._sum.inputTokens ?? 0,
        outputTokens: usage?._sum.outputTokens ?? 0,
        estimatedCost: (calls === 0 || unknownCostRecords > 0) ? null : knownCost,
        knownCost,
        unknownCostRecords,
      },
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
    };
  });

  const byStatus = Object.fromEntries(AGENT_STATUSES.map((s) => [s, 0]));
  for (const a of publicAgents) byStatus[a.status] += 1;

  return {
    agents: publicAgents,
    teams,
    summary: {
      totalAgents: publicAgents.length,
      totalTeams: teams.length,
      byStatus,
      workingNow: byStatus.THINKING + byStatus.WORKING,
    },
    generatedAt: new Date().toISOString(),
  };
}
