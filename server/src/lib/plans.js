// Phase 8 — Plans, usage limits, notifications.
//
// Billing is PREPARATION only: no payment provider is connected and
// nothing can be purchased. Prices below are planned display values;
// plan changes are manual (OWNER-only, labelled manual/trial).
//
// Monthly counters use the calendar month in UTC and are computed
// from real records (UsageRecord / Execution / WorkflowExecution),
// never from cached counters that could drift.
import { prisma } from './prisma.js';

export class PlanLimitError extends Error {
  constructor(limit, current, max, plan) {
    super(`Plan limit reached for ${limit}: ${current}/${max} on the ${plan} plan. Upgrade the plan or wait for the next period.`);
    this.code = 'PLAN_LIMIT';
    this.httpStatus = 402;
    this.details = { limit, current, max, plan };
  }
}

export const PLANS = {
  FREE: {
    plan: 'FREE', name: 'Free', priceMonthlyUsd: 0, purchasable: false,
    limits: {
      members: 3, agents: 15, teams: 3, workflows: 5, // agents: 8 seeded + room
      documents: 20, storageBytes: 50 * 1024 * 1024,
      monthlyAiCalls: 200, monthlyTokens: 200_000, monthlyExecutions: 50,
    },
  },
  PRO: {
    plan: 'PRO', name: 'Pro', priceMonthlyUsd: 19, purchasable: false,
    limits: {
      members: 10, agents: 50, teams: 20, workflows: 50,
      documents: 500, storageBytes: 2 * 1024 * 1024 * 1024,
      monthlyAiCalls: 5_000, monthlyTokens: 5_000_000, monthlyExecutions: 1_000,
    },
  },
  TEAM: {
    plan: 'TEAM', name: 'Team', priceMonthlyUsd: 49, purchasable: false,
    limits: {
      members: 50, agents: 200, teams: 100, workflows: 250,
      documents: 5_000, storageBytes: 20 * 1024 * 1024 * 1024,
      monthlyAiCalls: 25_000, monthlyTokens: 25_000_000, monthlyExecutions: 5_000,
    },
  },
};
export const PLAN_ORDER = ['FREE', 'PRO', 'TEAM'];
export const LIMIT_KEYS = Object.keys(PLANS.FREE.limits);

export function monthWindow(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end, period: start.toISOString().slice(0, 7) }; // YYYY-MM (UTC)
}

export async function ensureSubscription(organizationId) {
  return prisma.subscription.upsert({
    where: { organizationId },
    update: {},
    create: { organizationId, plan: 'FREE', status: 'active', planSource: 'manual' },
  });
}

export async function getPlan(organizationId) {
  const sub = await ensureSubscription(organizationId);
  return { subscription: sub, catalog: PLANS[sub.plan] || PLANS.FREE };
}

// Current usage for every limit, from real records.
export async function usageSnapshot(organizationId, now = new Date()) {
  const { start, end, period } = monthWindow(now);
  const [
    members, pendingInvites, agents, teams, workflows, documents, storage,
    aiCalls, tokenAgg, unknownTokenRecords, executions, workflowRuns,
  ] = await Promise.all([
    prisma.membership.count({ where: { organizationId } }),
    prisma.organizationInvite.count({
      where: { organizationId, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
    }),
    prisma.agent.count({ where: { organizationId, isArchived: false } }),
    prisma.team.count({ where: { organizationId } }),
    prisma.workflow.count({ where: { organizationId, status: { not: 'ARCHIVED' } } }),
    prisma.document.count({ where: { organizationId } }),
    prisma.document.aggregate({ where: { organizationId }, _sum: { sizeBytes: true } }),
    prisma.usageRecord.count({ where: { organizationId, createdAt: { gte: start, lt: end } } }),
    prisma.usageRecord.aggregate({
      where: { organizationId, createdAt: { gte: start, lt: end } },
      _sum: { inputTokens: true, outputTokens: true },
    }),
    prisma.usageRecord.count({
      where: {
        organizationId, createdAt: { gte: start, lt: end },
        OR: [{ inputTokens: null }, { outputTokens: null }],
      },
    }),
    prisma.execution.count({ where: { organizationId, createdAt: { gte: start, lt: end } } }),
    prisma.workflowExecution.count({ where: { organizationId, createdAt: { gte: start, lt: end } } }),
  ]);
  return {
    period, periodStart: start, periodEnd: end,
    usage: {
      members, pendingInvites, agents, teams, workflows, documents,
      storageBytes: storage._sum.sizeBytes ?? 0,
      monthlyAiCalls: aiCalls,
      monthlyTokens: (tokenAgg._sum.inputTokens ?? 0) + (tokenAgg._sum.outputTokens ?? 0),
      unknownTokenRecords,
      monthlyExecutions: executions + workflowRuns,
      executions, workflowRuns,
    },
  };
}

export function limitStatus(catalog, usage) {
  return LIMIT_KEYS.map((key) => {
    const max = catalog.limits[key];
    const current = usage[key] ?? 0;
    const ratio = max > 0 ? current / max : 0;
    return { key, current, max, ratio: Number(ratio.toFixed(4)), warning: ratio >= 0.8 && current < max, exceeded: current >= max };
  });
}

export async function planUsage(organizationId) {
  const [{ subscription, catalog }, snap] = await Promise.all([
    getPlan(organizationId), usageSnapshot(organizationId),
  ]);
  return {
    plan: catalog.plan, planName: catalog.name,
    priceMonthlyUsd: catalog.priceMonthlyUsd, purchasable: false,
    billingConnected: false,
    subscription: {
      status: subscription.status, planSource: subscription.planSource,
      billingProvider: subscription.billingProvider,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      trialEndsAt: subscription.trialEndsAt,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    },
    period: snap.period, periodStart: snap.periodStart, periodEnd: snap.periodEnd,
    usage: snap.usage,
    limits: limitStatus(catalog, snap.usage),
    catalog: PLAN_ORDER.map((p) => ({
      plan: p, name: PLANS[p].name, priceMonthlyUsd: PLANS[p].priceMonthlyUsd,
      purchasable: false, limits: PLANS[p].limits,
    })),
  };
}

export async function notifyUsers(organizationId, userIds, { type, title, body = '', data = {} }) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  await prisma.notification.createMany({
    data: ids.map((userId) => ({ userId, organizationId, type, title, body, data })),
  }).catch(() => {});
}

export async function notifyOrgAdmins(organizationId, payload) {
  const admins = await prisma.membership.findMany({
    where: { organizationId, role: { in: ['OWNER', 'ADMIN'] } },
    select: { userId: true },
  });
  await notifyUsers(organizationId, admins.map((a) => a.userId), payload);
}

// 80% soft warning: one notification per limit per UTC month per admin.
async function maybeWarn(organizationId, key, current, max, period) {
  if (max <= 0 || current / max < 0.8) return;
  const admins = await prisma.membership.findMany({
    where: { organizationId, role: { in: ['OWNER', 'ADMIN'] } },
    select: { userId: true },
  });
  for (const { userId } of admins) {
    const existing = await prisma.notification.findFirst({
      where: {
        userId, organizationId, type: 'limit.warning',
        data: { path: ['limit'], equals: key },
        AND: [{ data: { path: ['period'], equals: period } }],
      },
      select: { id: true },
    }).catch(() => null);
    if (!existing) {
      await prisma.notification.create({
        data: {
          userId, organizationId, type: 'limit.warning',
          title: `Usage warning: ${key} at ${Math.round((current / max) * 100)}% of plan limit`,
          body: `${current} of ${max} used for ${period}.`,
          data: { limit: key, period, current, max, link: '/settings?tab=plan' },
        },
      }).catch(() => {});
    }
  }
}

// Throws PlanLimitError when current + increment would exceed the max.
// `currentOverride` lets call sites count pending invites / incoming
// bytes precisely. Returns the limit status (incl. 80% warning flag).
export async function assertWithinLimit(organizationId, key, increment = 1, currentOverride = null) {
  const [{ catalog }, snap] = await Promise.all([
    getPlan(organizationId), usageSnapshot(organizationId),
  ]);
  const max = catalog.limits[key];
  const current = currentOverride ?? snap.usage[key] ?? 0;
  if (current + increment > max) throw new PlanLimitError(key, current, max, catalog.plan);
  const after = current + increment;
  await maybeWarn(organizationId, key, after, max, snap.period);
  return { key, current: after, max, warning: max > 0 && after / max >= 0.8, plan: catalog.plan };
}

// Preflight before every provider call. Token usage is checked on
// recorded usage so far this month; a single call may push slightly
// past the token limit and is then blocked on the next call — this is
// documented rather than pretending we can predict provider tokens.
export async function assertAiCallAllowed(organizationId) {
  await assertWithinLimit(organizationId, 'monthlyAiCalls', 1);
  const [{ catalog }, snap] = await Promise.all([
    getPlan(organizationId), usageSnapshot(organizationId),
  ]);
  const max = catalog.limits.monthlyTokens;
  if (snap.usage.monthlyTokens >= max) {
    throw new PlanLimitError('monthlyTokens', snap.usage.monthlyTokens, max, catalog.plan);
  }
  await maybeWarn(organizationId, 'monthlyTokens', snap.usage.monthlyTokens, max, snap.period);
}
