// Phase 8 — SaaS readiness: organizations/members/invites/roles,
// plans + enforced limits, analytics, audit viewer, notifications,
// and billing PREPARATION (honest 501s — no provider, no charges).
//
// Invites: no email provider is connected, so the invite link is
// shown once to the inviter to share themselves. Tokens are stored
// only as SHA-256 hashes.
import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { rateLimitHandler } from '../lib/rate-limit.js';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { COOKIE, signToken, verifyToken, requireAuth, requireRole, cookieOptions } from '../middleware/auth.js';
import { ensureCatalog, STARTER_AGENTS } from '../lib/catalog.js';
import {
  PLANS, PLAN_ORDER, PlanLimitError, assertWithinLimit, ensureSubscription,
  limitStatus, notifyOrgAdmins, notifyUsers, planUsage, usageSnapshot,
} from '../lib/plans.js';

const router = Router();
const admins = requireRole('OWNER', 'ADMIN');
const owners = requireRole('OWNER');
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 100, standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler });
const orgId = (req) => req.organization.id;
const ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];

class SaasError extends Error {
  constructor(code, message, httpStatus = 400, details) {
    super(message); this.code = code; this.httpStatus = httpStatus; this.details = details;
  }
}
function handleError(err, res, next) {
  if (err instanceof SaasError || err instanceof PlanLimitError) {
    return res.status(err.httpStatus).json({
      error: { code: err.code, message: err.message, details: err.details },
    });
  }
  return next(err);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (err) { handleError(err, res, next); }
};
const audit = (organizationId, userId, action, entity, entityId, metadata = {}) =>
  prisma.auditLog.create({ data: { organizationId, userId, action, entity, entityId, metadata } }).catch(() => {});
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, locale: u.locale, theme: u.theme });
const slugify = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'org';
function setCookie(res, token) {
  res.cookie(COOKIE, token, cookieOptions());
}
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const inviteStatus = (inv, now = new Date()) => inv.acceptedAt ? 'ACCEPTED'
  : inv.revokedAt ? 'REVOKED' : inv.expiresAt <= now ? 'EXPIRED' : 'PENDING';
const publicInvite = (inv) => ({
  id: inv.id, email: inv.email, role: inv.role, status: inviteStatus(inv),
  expiresAt: inv.expiresAt, acceptedAt: inv.acceptedAt, revokedAt: inv.revokedAt,
  invitedBy: inv.invitedBy ? { id: inv.invitedBy.id, name: inv.invitedBy.name, email: inv.invitedBy.email } : null,
  createdAt: inv.createdAt,
});

// ---------- billing preparation (public webhook path first) ----------
// No payment provider is connected. These endpoints exist so clients
// get an honest, machine-readable answer — never a fake checkout.
const billingNotConnected = (req, res) => res.status(501).json({
  error: {
    code: 'BILLING_NOT_CONNECTED',
    message: 'Billing is not connected yet. Plans are manual/trial only and nothing can be purchased. See docs/BILLING.md.',
  },
});
router.post('/billing/webhook', billingNotConnected);

// ---------- invite preview / accept (token is the credential) ----------
async function loadInvite(token) {
  const inv = await prisma.organizationInvite.findUnique({
    where: { tokenHash: sha256(token) },
    include: { organization: { select: { id: true, name: true, slug: true } }, invitedBy: true },
  });
  if (!inv) throw new SaasError('INVITE_NOT_FOUND', 'Invite not found', 404);
  return inv;
}
router.get('/invites/:token', limiter, wrap(async (req, res) => {
  const inv = await loadInvite(req.params.token);
  res.json({
    invite: {
      email: inv.email, role: inv.role, status: inviteStatus(inv),
      expiresAt: inv.expiresAt, organization: inv.organization,
    },
  });
}));
const acceptSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  password: z.string().min(8).max(200).optional(),
}).strict();
router.post('/invites/:token/accept', limiter, wrap(async (req, res) => {
  const data = acceptSchema.parse(req.body || {});
  const inv = await loadInvite(req.params.token);
  const status = inviteStatus(inv);
  if (status !== 'PENDING') throw new SaasError('INVITE_NOT_PENDING', `Invite is ${status.toLowerCase()}`, 409);

  // Optional session: an already-signed-in user accepts as themselves.
  let sessionUser = null;
  const token = req.cookies?.[COOKIE] || (req.headers.authorization || '').replace('Bearer ', '');
  if (token) {
    try {
      const payload = verifyToken(token);
      sessionUser = await prisma.user.findUnique({ where: { id: payload.sub } });
    } catch { sessionUser = null; }
  }
  await assertWithinLimit(inv.organizationId, 'members', 1);
  let user = sessionUser;
  if (user && user.email !== inv.email) {
    throw new SaasError('INVITE_EMAIL_MISMATCH',
      `This invite is for ${inv.email}; you are signed in as ${user.email}. Log out and accept with the invited email.`, 403);
  }
  if (!user) {
    const existing = await prisma.user.findUnique({ where: { email: inv.email } });
    if (existing) {
      throw new SaasError('LOGIN_REQUIRED',
        'An account with this email already exists. Log in first, then open the invite link again.', 409);
    }
    if (!data.name || !data.password) {
      throw new SaasError('ACCOUNT_DETAILS_REQUIRED', 'Name and password are required to create your account', 400);
    }
    user = await prisma.user.create({
      data: { email: inv.email, name: data.name, passwordHash: await bcrypt.hash(data.password, 12) },
    });
  }
  const already = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: user.id, organizationId: inv.organizationId } },
  });
  if (already) throw new SaasError('ALREADY_MEMBER', 'You are already a member of this organization', 409);
  const membership = await prisma.$transaction(async (tx) => {
    const m = await tx.membership.create({
      data: { userId: user.id, organizationId: inv.organizationId, role: inv.role },
    });
    await tx.organizationInvite.update({
      where: { id: inv.id }, data: { acceptedAt: new Date(), acceptedById: user.id },
    });
    return m;
  });
  await audit(inv.organizationId, user.id, 'member.invite_accepted', 'OrganizationInvite', inv.id,
    { email: inv.email, role: inv.role });
  await notifyOrgAdmins(inv.organizationId, {
    type: 'invite.accepted', title: `${user.name} joined ${inv.organization.name}`,
    body: `${user.email} accepted the invite as ${inv.role}.`,
    data: { inviteId: inv.id, link: '/settings?tab=members' },
  });
  setCookie(res, signToken(user, inv.organizationId));
  res.status(201).json({
    user: publicUser(user), organization: inv.organization, role: membership.role,
  });
}));

// ---------- everything below requires a session ----------
router.use(requireAuth);

// Organizations: list mine, create, switch, update name/slug.
router.get('/organizations', wrap(async (req, res) => {
  const memberships = await prisma.membership.findMany({
    where: { userId: req.user.id },
    include: { organization: true },
    orderBy: { createdAt: 'asc' },
  });
  res.json({
    organizations: memberships.map((m) => ({
      ...m.organization, role: m.role, isActive: m.organizationId === orgId(req),
    })),
    activeOrganizationId: orgId(req),
  });
}));
router.post('/organizations', limiter, wrap(async (req, res) => {
  const data = z.object({ name: z.string().trim().min(1).max(120) }).strict().parse(req.body);
  const maxOrgs = Number(process.env.MAX_ORGS_PER_USER) || 10;
  const membershipCount = await prisma.membership.count({ where: { userId: req.user.id } });
  if (membershipCount >= maxOrgs) {
    throw new SaasError('ORG_LIMIT', `You already belong to ${membershipCount} organizations (max ${maxOrgs}).`, 403);
  }
  await ensureCatalog(prisma);
  const result = await prisma.$transaction(async (tx) => {
    const org = await tx.organization.create({
      data: { name: data.name, slug: `${slugify(data.name)}-${crypto.randomBytes(4).toString('hex')}` },
    });
    await tx.membership.create({ data: { userId: req.user.id, organizationId: org.id, role: 'OWNER' } });
    await tx.subscription.create({ data: { organizationId: org.id, plan: 'FREE', planSource: 'manual' } });
    const agents = [];
    for (const a of STARTER_AGENTS) {
      agents.push(await tx.agent.create({
        data: { ...a, organizationId: org.id, createdById: req.user.id, status: 'AVAILABLE' },
      }));
    }
    const team = await tx.team.create({
      data: { organizationId: org.id, name: 'Team Room', description: 'Your starter AI workforce', leaderAgentId: agents[0].id },
    });
    for (const a of agents) await tx.teamMember.create({ data: { teamId: team.id, agentId: a.id } });
    return org;
  });
  await audit(result.id, req.user.id, 'organization.created', 'Organization', result.id);
  setCookie(res, signToken(req.user, result.id));
  res.status(201).json({ user: publicUser(req.user), organization: result, role: 'OWNER' });
}));
router.post('/organizations/:id/switch', wrap(async (req, res) => {
  const membership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: req.user.id, organizationId: req.params.id } },
    include: { organization: true },
  });
  if (!membership) throw new SaasError('NO_MEMBERSHIP', 'No membership in this organization', 403);
  setCookie(res, signToken(req.user, membership.organizationId));
  res.json({ user: publicUser(req.user), organization: membership.organization, role: membership.role });
}));
router.patch('/organization', admins, wrap(async (req, res) => {
  const data = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    slug: z.string().trim().min(3).max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      'Slug must be lowercase letters, numbers and single hyphens').optional(),
  }).strict().refine((d) => d.name || d.slug, { message: 'Nothing to update' }).parse(req.body);
  if (data.slug && data.slug !== req.organization.slug) {
    const taken = await prisma.organization.findUnique({ where: { slug: data.slug } });
    if (taken) throw new SaasError('SLUG_TAKEN', 'That slug is already used by another organization', 409);
  }
  const organization = await prisma.organization.update({ where: { id: orgId(req) }, data });
  await audit(orgId(req), req.user.id, 'organization.updated', 'Organization', orgId(req), data);
  res.json({ organization });
}));

// Members + invites.
router.get('/members', wrap(async (req, res) => {
  const memberships = await prisma.membership.findMany({
    where: { organizationId: orgId(req) },
    include: { user: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: 'asc' },
  });
  res.json({
    members: memberships.map((m) => ({
      id: m.id, userId: m.userId, name: m.user.name, email: m.user.email,
      role: m.role, joinedAt: m.createdAt, isSelf: m.userId === req.user.id,
    })),
  });
}));
const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(ROLES).default('MEMBER'),
  expiresInDays: z.number().int().min(1).max(30).default(7),
}).strict();
router.get('/organization/invites', admins, wrap(async (req, res) => {
  const invites = await prisma.organizationInvite.findMany({
    where: { organizationId: orgId(req) },
    include: { invitedBy: { select: { id: true, name: true, email: true } } },
    orderBy: { createdAt: 'desc' }, take: 100,
  });
  res.json({ invites: invites.map(publicInvite), emailProviderConnected: false });
}));
// Phase 9 QA (high): invite hierarchy matches member management —
// an ADMIN may only create/resend/revoke MEMBER/VIEWER invites.
// Previously an ADMIN could resend an OWNER invite, receive the
// fresh token, and accept it as OWNER.
function assertCanInvite(req, role) {
  if (req.membership.role === 'OWNER') return;
  if (req.membership.role === 'ADMIN' && ['MEMBER', 'VIEWER'].includes(role)) return;
  throw new SaasError('FORBIDDEN',
    'You can only invite roles below your own. Ask an owner for ADMIN/OWNER invites.', 403);
}
router.post('/organization/invites', admins, limiter, wrap(async (req, res) => {
  const data = inviteSchema.parse(req.body);
  const email = data.email.toLowerCase();
  assertCanInvite(req, data.role);
  const existingUser = await prisma.user.findUnique({ where: { email } });
  if (existingUser) {
    const member = await prisma.membership.findUnique({
      where: { userId_organizationId: { userId: existingUser.id, organizationId: orgId(req) } },
    });
    if (member) throw new SaasError('ALREADY_MEMBER', 'That email is already a member', 409);
  }
  const pending = await prisma.organizationInvite.findFirst({
    where: {
      organizationId: orgId(req), email, acceptedAt: null, revokedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (pending) {
    throw new SaasError('INVITE_PENDING', 'A pending invite for that email already exists; resend it instead', 409,
      { inviteId: pending.id });
  }
  const snap = await usageSnapshot(orgId(req));
  await assertWithinLimit(orgId(req), 'members', 1, snap.usage.members + snap.usage.pendingInvites);
  const token = crypto.randomBytes(32).toString('base64url');
  const inv = await prisma.organizationInvite.create({
    data: {
      organizationId: orgId(req), email, role: data.role,
      tokenHash: sha256(token), invitedById: req.user.id,
      expiresAt: new Date(Date.now() + data.expiresInDays * 24 * 3600 * 1000),
    },
    include: { invitedBy: { select: { id: true, name: true, email: true } } },
  });
  await audit(orgId(req), req.user.id, 'member.invited', 'OrganizationInvite', inv.id,
    { email, role: data.role });
  if (existingUser) {
    await notifyUsers(orgId(req), [existingUser.id], {
      type: 'invite.received',
      title: `Invitation to join ${req.organization.name}`,
      body: `You were invited as ${data.role}. Open the invite link your inviter shares with you.`,
      data: { inviteId: inv.id },
    });
  }
  // No email provider: the link is returned once for the inviter to share.
  res.status(201).json({
    invite: publicInvite(inv), inviteToken: token,
    invitePath: `/invite/${token}`, emailProviderConnected: false,
  });
}));
async function loadOrgInvite(req) {
  const inv = await prisma.organizationInvite.findFirst({
    where: { id: req.params.id, organizationId: orgId(req) },
    include: { invitedBy: { select: { id: true, name: true, email: true } } },
  });
  if (!inv) throw new SaasError('NOT_FOUND', 'Invite not found', 404);
  return inv;
}
router.post('/organization/invites/:id/resend', admins, limiter, wrap(async (req, res) => {
  const inv = await loadOrgInvite(req);
  assertCanInvite(req, inv.role);
  if (inviteStatus(inv) !== 'PENDING') {
    // Reviving an expired/revoked invite consumes a member slot.
    const snap = await usageSnapshot(orgId(req));
    await assertWithinLimit(orgId(req), 'members', 1, snap.usage.members + snap.usage.pendingInvites);
  }
  if (inviteStatus(inv) === 'ACCEPTED') throw new SaasError('INVITE_ACCEPTED', 'Invite already accepted', 409);
  const token = crypto.randomBytes(32).toString('base64url');
  const updated = await prisma.organizationInvite.update({
    where: { id: inv.id },
    data: {
      tokenHash: sha256(token), revokedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    },
    include: { invitedBy: { select: { id: true, name: true, email: true } } },
  });
  await audit(orgId(req), req.user.id, 'member.invite_resent', 'OrganizationInvite', inv.id, { email: inv.email });
  res.json({ invite: publicInvite(updated), inviteToken: token, invitePath: `/invite/${token}` });
}));
router.post('/organization/invites/:id/revoke', admins, wrap(async (req, res) => {
  const inv = await loadOrgInvite(req);
  assertCanInvite(req, inv.role);
  if (inviteStatus(inv) === 'ACCEPTED') throw new SaasError('INVITE_ACCEPTED', 'Invite already accepted', 409);
  const updated = await prisma.organizationInvite.update({
    where: { id: inv.id }, data: { revokedAt: new Date() },
    include: { invitedBy: { select: { id: true, name: true, email: true } } },
  });
  await audit(orgId(req), req.user.id, 'member.invite_revoked', 'OrganizationInvite', inv.id, { email: inv.email });
  res.json({ invite: publicInvite(updated) });
}));

async function loadMembership(req, membershipId) {
  const m = await prisma.membership.findFirst({
    where: { id: membershipId, organizationId: orgId(req) },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  if (!m) throw new SaasError('NOT_FOUND', 'Member not found', 404);
  return m;
}
async function ownerCount(organizationId) {
  return prisma.membership.count({ where: { organizationId, role: 'OWNER' } });
}
function assertCanManage(req, target) {
  const actor = req.membership.role;
  if (actor === 'OWNER') return;
  if (actor === 'ADMIN' && !['OWNER', 'ADMIN'].includes(target.role)) return;
  throw new SaasError('FORBIDDEN', 'Insufficient role to manage this member', 403);
}
router.patch('/members/:id/role', admins, wrap(async (req, res) => {
  const { role } = z.object({ role: z.enum(ROLES) }).strict().parse(req.body);
  const target = await loadMembership(req, req.params.id);
  assertCanManage(req, target);
  if (role === 'OWNER' && req.membership.role !== 'OWNER') {
    throw new SaasError('FORBIDDEN', 'Only an owner can grant the owner role', 403);
  }
  if (target.role === 'OWNER' && role !== 'OWNER' && (await ownerCount(orgId(req))) <= 1) {
    throw new SaasError('LAST_OWNER', 'The last owner cannot be demoted; transfer ownership first', 409);
  }
  const updated = await prisma.membership.update({ where: { id: target.id }, data: { role } });
  await audit(orgId(req), req.user.id, 'member.role_changed', 'Membership', target.id,
    { userId: target.userId, from: target.role, to: role });
  await notifyUsers(orgId(req), [target.userId], {
    type: 'member.role_changed', title: `Your role in ${req.organization.name} is now ${role}`,
    data: { link: '/settings?tab=members' },
  });
  res.json({ member: { id: updated.id, userId: updated.userId, role: updated.role } });
}));
router.delete('/members/:id', admins, wrap(async (req, res) => {
  const target = await loadMembership(req, req.params.id);
  if (target.userId === req.user.id) {
    throw new SaasError('USE_LEAVE', 'Use leave organization to remove yourself', 400);
  }
  assertCanManage(req, target);
  if (target.role === 'OWNER' && (await ownerCount(orgId(req))) <= 1) {
    throw new SaasError('LAST_OWNER', 'The last owner cannot be removed; transfer ownership first', 409);
  }
  await prisma.membership.delete({ where: { id: target.id } });
  await audit(orgId(req), req.user.id, 'member.removed', 'Membership', target.id,
    { userId: target.userId, email: target.user.email, role: target.role });
  res.json({ ok: true });
}));
router.post('/organization/leave', wrap(async (req, res) => {
  if (req.membership.role === 'OWNER' && (await ownerCount(orgId(req))) <= 1) {
    throw new SaasError('LAST_OWNER', 'The last owner cannot leave; transfer ownership first', 409);
  }
  await prisma.membership.delete({ where: { id: req.membership.id } });
  await audit(orgId(req), req.user.id, 'member.left', 'Membership', req.membership.id, {});
  const next = await prisma.membership.findFirst({
    where: { userId: req.user.id }, include: { organization: true }, orderBy: { createdAt: 'asc' },
  });
  if (next) {
    setCookie(res, signToken(req.user, next.organizationId));
    return res.json({ ok: true, user: publicUser(req.user), organization: next.organization, role: next.role });
  }
  res.clearCookie(COOKIE, { path: '/' });
  return res.json({ ok: true, organization: null, role: null });
}));
router.post('/organization/transfer-ownership', owners, wrap(async (req, res) => {
  const { membershipId } = z.object({ membershipId: z.string().uuid() }).strict().parse(req.body);
  const target = await loadMembership(req, membershipId);
  if (target.userId === req.user.id) throw new SaasError('ALREADY_OWNER', 'You already own this organization', 409);
  await prisma.$transaction([
    prisma.membership.update({ where: { id: target.id }, data: { role: 'OWNER' } }),
    prisma.membership.update({ where: { id: req.membership.id }, data: { role: 'ADMIN' } }),
  ]);
  await audit(orgId(req), req.user.id, 'organization.ownership_transferred', 'Organization', orgId(req),
    { toUserId: target.userId, toEmail: target.user.email });
  await notifyUsers(orgId(req), [target.userId], {
    type: 'organization.ownership_transferred',
    title: `You are now the owner of ${req.organization.name}`,
    data: { link: '/settings?tab=members' },
  });
  res.json({ ok: true, role: 'ADMIN', newOwner: { userId: target.userId, email: target.user.email } });
}));

// Plan + billing preparation.
router.get('/plans', wrap(async (req, res) => {
  res.json({
    plans: PLAN_ORDER.map((p) => ({ ...PLANS[p], purchasable: false })),
    billingConnected: false,
    note: 'Prices are planned. Billing is not connected yet; nothing can be purchased.',
  });
}));
router.get('/plan', wrap(async (req, res) => {
  res.json(await planUsage(orgId(req)));
}));
router.patch('/plan', owners, wrap(async (req, res) => {
  // Manual plan changes are a pre-billing trial mechanism. In
  // production they are OFF unless the operator explicitly enables
  // them, so owners cannot self-upgrade for free after launch.
  if (process.env.NODE_ENV === 'production'
    && process.env.ALLOW_MANUAL_PLAN_CHANGE !== 'true') {
    throw new SaasError('MANUAL_PLAN_CHANGE_DISABLED',
      'Manual plan changes are disabled in production. Billing is not connected yet (docs/BILLING.md).', 403);
  }
  const data = z.object({
    plan: z.enum(PLAN_ORDER),
    planSource: z.enum(['manual', 'trial']).default('manual'),
    trialDays: z.number().int().min(1).max(90).optional(),
  }).strict().parse(req.body);
  const sub = await ensureSubscription(orgId(req));
  const snap = await usageSnapshot(orgId(req));
  const target = PLANS[data.plan];
  const over = limitStatus(target, snap.usage).filter((l) => l.current > l.max);
  const isDowngrade = PLAN_ORDER.indexOf(data.plan) < PLAN_ORDER.indexOf(sub.plan);
  if (isDowngrade && over.length) {
    // Never delete data to fit a plan: block and name what is over.
    throw new SaasError('PLAN_DOWNGRADE_BLOCKED',
      'Current usage exceeds the target plan limits. Reduce usage first; no data was changed.',
      409, { overLimits: over });
  }
  const now = new Date();
  const updated = await prisma.subscription.update({
    where: { organizationId: orgId(req) },
    data: {
      plan: data.plan, planSource: data.planSource,
      status: data.planSource === 'trial' ? 'trialing' : 'active',
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 3600 * 1000),
      trialEndsAt: data.planSource === 'trial'
        ? new Date(now.getTime() + (data.trialDays || 14) * 24 * 3600 * 1000) : null,
      cancelAtPeriodEnd: false,
    },
  });
  await audit(orgId(req), req.user.id, 'plan.changed', 'Subscription', updated.id,
    { from: sub.plan, to: data.plan, planSource: data.planSource, manual: true });
  await notifyOrgAdmins(orgId(req), {
    type: 'plan.changed', title: `Plan changed to ${target.name} (manual, no payment)`,
    data: { link: '/settings?tab=plan' },
  });
  res.json(await planUsage(orgId(req)));
}));
router.get('/billing', wrap(async (req, res) => {
  const sub = await ensureSubscription(orgId(req));
  res.json({
    billingConnected: false, provider: sub.billingProvider,
    plan: sub.plan, status: sub.status, planSource: sub.planSource,
    message: 'Billing is not connected yet. See docs/BILLING.md for the integration plan.',
  });
}));
router.post('/billing/checkout', owners, billingNotConnected);
router.post('/billing/portal', owners, billingNotConnected);

// Analytics from real records. Team attribution: a usage record counts
// toward every team its agent belongs to, so team totals can sum to
// more than the org total when agents are in multiple teams (documented
// double-count rule; org/provider/model/agent totals never double-count).
router.get('/analytics', wrap(async (req, res) => {
  const q = z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    granularity: z.enum(['day', 'month']).default('day'),
  }).parse(req.query);
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 24 * 3600 * 1000);
  if (from >= to) throw new SaasError('BAD_RANGE', 'from must be before to', 400);
  if (to - from > 366 * 24 * 3600 * 1000) throw new SaasError('BAD_RANGE', 'Range is limited to 366 days', 400);
  const oid = orgId(req);
  const [records, executions, workflowRuns, teamMembers] = await Promise.all([
    prisma.usageRecord.findMany({
      where: { organizationId: oid, createdAt: { gte: from, lt: to } },
      include: {
        provider: { select: { slug: true, name: true } },
        model: { select: { slug: true, name: true } },
        agent: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' }, take: 50001,
    }),
    prisma.execution.findMany({
      where: { organizationId: oid, createdAt: { gte: from, lt: to } },
      select: { status: true, startedAt: true, finishedAt: true },
      orderBy: { createdAt: 'asc' }, take: 50001,
    }),
    prisma.workflowExecution.findMany({
      where: { organizationId: oid, createdAt: { gte: from, lt: to } },
      select: { status: true, startedAt: true, finishedAt: true },
      orderBy: { createdAt: 'asc' }, take: 50001,
    }),
    prisma.teamMember.findMany({
      where: { team: { organizationId: oid } },
      include: { team: { select: { id: true, name: true } } },
    }),
  ]);
  const truncatedInput = records.length > 50000 || executions.length > 50000
    || workflowRuns.length > 50000;
  records.length = Math.min(records.length, 50000);
  executions.length = Math.min(executions.length, 50000);
  workflowRuns.length = Math.min(workflowRuns.length, 50000);
  const bucketKey = (d) => q.granularity === 'month'
    ? d.toISOString().slice(0, 7) : d.toISOString().slice(0, 10);
  const emptyAgg = () => ({
    calls: 0, successes: 0, failures: 0, inputTokens: 0, outputTokens: 0,
    knownCost: 0, unknownCostRecords: 0, durationMsTotal: 0, durationCount: 0,
  });
  const add = (agg, r) => {
    agg.calls += 1;
    if (r.success) agg.successes += 1; else agg.failures += 1;
    agg.inputTokens += r.inputTokens ?? 0;
    agg.outputTokens += r.outputTokens ?? 0;
    if (r.estimatedCost === null) agg.unknownCostRecords += 1;
    else agg.knownCost += Number(r.estimatedCost);
    if (r.durationMs !== null && r.durationMs !== undefined) {
      agg.durationMsTotal += r.durationMs; agg.durationCount += 1;
    }
  };
  const finish = (agg) => ({
    calls: agg.calls, successes: agg.successes, failures: agg.failures,
    successRate: agg.calls ? Number((agg.successes / agg.calls).toFixed(4)) : null,
    inputTokens: agg.inputTokens, outputTokens: agg.outputTokens,
    totalTokens: agg.inputTokens + agg.outputTokens,
    knownCost: Number(agg.knownCost.toFixed(10)),
    estimatedCost: agg.unknownCostRecords > 0 ? null : Number(agg.knownCost.toFixed(10)),
    unknownCostRecords: agg.unknownCostRecords,
    avgDurationMs: agg.durationCount ? Math.round(agg.durationMsTotal / agg.durationCount) : null,
  });
  const totals = emptyAgg();
  const series = new Map(); const byProvider = new Map(); const byModel = new Map();
  const byAgent = new Map(); const byTeam = new Map();
  const agentTeams = new Map();
  for (const tm of teamMembers) {
    if (!agentTeams.has(tm.agentId)) agentTeams.set(tm.agentId, []);
    agentTeams.get(tm.agentId).push(tm.team);
  }
  const put = (map, key, label, r) => {
    if (!map.has(key)) map.set(key, { key, label, agg: emptyAgg() });
    add(map.get(key).agg, r);
  };
  for (const r of records) {
    add(totals, r);
    put(series, bucketKey(r.createdAt), bucketKey(r.createdAt), r);
    if (r.provider) put(byProvider, r.provider.slug, r.provider.name, r);
    if (r.model) put(byModel, r.model.slug, r.model.name, r);
    if (r.agent) {
      put(byAgent, r.agent.id, r.agent.name, r);
      for (const team of agentTeams.get(r.agent.id) || []) put(byTeam, team.id, team.name, r);
    }
  }
  const rows = (map) => [...map.values()]
    .map(({ key, label, agg }) => ({ key, label, ...finish(agg) }))
    .sort((a, b) => b.calls - a.calls);
  const runStats = (runs) => ({
    total: runs.length,
    completed: runs.filter((r) => r.status === 'COMPLETED').length,
    failed: runs.filter((r) => r.status === 'FAILED').length,
    cancelled: runs.filter((r) => r.status === 'CANCELLED').length,
    running: runs.filter((r) => ['RUNNING', 'QUEUED', 'PAUSED', 'WAITING_APPROVAL'].includes(r.status)).length,
    avgDurationMs: (() => {
      const done = runs.filter((r) => r.startedAt && r.finishedAt);
      return done.length
        ? Math.round(done.reduce((s, r) => s + (r.finishedAt - r.startedAt), 0) / done.length) : null;
    })(),
  });
  // In-memory aggregation cap: say so instead of silently truncating.
  const truncated = truncatedInput;
  res.json({
    range: { from, to, granularity: q.granularity },
    truncated,
    ...(truncated ? { truncationNote: 'More than 50,000 records in range; totals cover the earliest 50,000. Narrow the date range for exact totals.' } : {}),
    totals: finish(totals),
    series: [...series.values()].sort((a, b) => a.key.localeCompare(b.key))
      .map(({ key, agg }) => ({ bucket: key, ...finish(agg) })),
    byProvider: rows(byProvider), byModel: rows(byModel),
    byAgent: rows(byAgent), byTeam: rows(byTeam),
    topAgents: rows(byAgent).slice(0, 5), topModels: rows(byModel).slice(0, 5),
    executions: runStats(executions), workflowRuns: runStats(workflowRuns),
    teamAttributionNote: 'A usage record counts toward every team its agent belongs to; team totals can exceed the org total. Org/provider/model/agent totals never double-count.',
  });
}));

// Audit viewer (OWNER/ADMIN).
router.get('/audit-logs', admins, wrap(async (req, res) => {
  const q = z.object({
    action: z.string().max(120).optional(),
    actorId: z.string().uuid().optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }).parse(req.query);
  const where = {
    organizationId: orgId(req),
    ...(q.action ? { action: { contains: q.action } } : {}),
    ...(q.actorId ? { userId: q.actorId } : {}),
    ...(q.from || q.to ? {
      createdAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lt: new Date(q.to) } : {}) },
    } : {}),
  };
  const [total, logs] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where, orderBy: { createdAt: 'desc' },
      skip: (q.page - 1) * q.limit, take: q.limit,
      include: { user: { select: { id: true, name: true, email: true } } },
    }),
  ]);
  res.json({ logs, total, page: q.page, limit: q.limit, pages: Math.ceil(total / q.limit) || 1 });
}));

// Notifications (own only).
router.get('/notifications', wrap(async (req, res) => {
  const q = z.object({
    unreadOnly: z.enum(['true', 'false']).default('false'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }).parse(req.query);
  const where = { userId: req.user.id, ...(q.unreadOnly === 'true' ? { isRead: false } : {}) };
  const [notifications, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where, orderBy: { createdAt: 'desc' }, take: q.limit,
      include: { organization: { select: { id: true, name: true } } },
    }),
    prisma.notification.count({ where: { userId: req.user.id, isRead: false } }),
  ]);
  res.json({ notifications, unreadCount });
}));
router.patch('/notifications/:id/read', wrap(async (req, res) => {
  const n = await prisma.notification.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!n) throw new SaasError('NOT_FOUND', 'Notification not found', 404);
  const updated = await prisma.notification.update({
    where: { id: n.id }, data: { isRead: true, readAt: new Date() },
  });
  res.json({ notification: updated });
}));
router.post('/notifications/read-all', wrap(async (req, res) => {
  const r = await prisma.notification.updateMany({
    where: { userId: req.user.id, isRead: false },
    data: { isRead: true, readAt: new Date() },
  });
  res.json({ ok: true, marked: r.count });
}));

export default router;
