import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  effectivePlan,
  evaluateScholarshipGrant,
  formatScholarshipEndDate,
  hasPaidPlanAccess,
  isPaidSubscription,
  isScholarshipActive,
  planSource,
  scholarshipEndsAt,
  scholarshipQuota,
  SCHOLARSHIP_MONTHS,
  SCHOLARSHIP_PAID_RATIO,
} from '@/lib/plans/rules';

const free = { status: 'CANCELED', current_period_end: null, grace_period_end: null, mp_preapproval_id: null };
const paid = {
  status: 'ACTIVE',
  current_period_end: null,
  grace_period_end: null,
  mp_preapproval_id: 'preapproval-1',
};
const now = new Date('2026-06-15T12:00:00Z');

describe('Premium solidario quota', () => {
  it('uses one seat every four paid Premium subscriptions', () => {
    expect(SCHOLARSHIP_PAID_RATIO).toBe(4);
    expect(SCHOLARSHIP_MONTHS).toBe(12);
    expect(scholarshipQuota(0)).toBe(0);
    expect(scholarshipQuota(3)).toBe(0);
    expect(scholarshipQuota(4)).toBe(1);
    expect(scholarshipQuota(7)).toBe(1);
    expect(scholarshipQuota(8)).toBe(2);
    expect(scholarshipQuota(-1)).toBe(0);
  });

  it('does not count a scholarship as a paid subscription', () => {
    const scholar = {
      ...free,
      scholarship: { starts_at: '2026-01-01T00:00:00Z', ends_at: '2027-01-01T00:00:00Z' },
    };
    expect(isPaidSubscription(scholar)).toBe(false);
    expect(isPaidSubscription(paid)).toBe(true);
    expect(isPaidSubscription({ ...paid, mp_preapproval_id: null })).toBe(false);
    expect(hasPaidPlanAccess(scholar, now)).toBe(false);
  });

  it('rejects grants when the quota is full, the user already pays, or already has a seat', () => {
    expect(
      evaluateScholarshipGrant({
        paidPremiumCount: 4,
        activeScholarshipCount: 0,
        targetHasPaidPremium: false,
        targetHasActiveScholarship: false,
      })
    ).toEqual({ ok: true });
    expect(
      evaluateScholarshipGrant({
        paidPremiumCount: 0,
        activeScholarshipCount: 0,
        targetHasPaidPremium: false,
        targetHasActiveScholarship: false,
      })
    ).toEqual({ ok: false, reason: 'quota' });
    expect(
      evaluateScholarshipGrant({
        paidPremiumCount: 7,
        activeScholarshipCount: 1,
        targetHasPaidPremium: false,
        targetHasActiveScholarship: false,
      })
    ).toEqual({ ok: false, reason: 'quota' });
    expect(
      evaluateScholarshipGrant({
        paidPremiumCount: 8,
        activeScholarshipCount: 1,
        targetHasPaidPremium: false,
        targetHasActiveScholarship: false,
      })
    ).toEqual({ ok: true });
    expect(
      evaluateScholarshipGrant({
        paidPremiumCount: 8,
        activeScholarshipCount: 0,
        targetHasPaidPremium: true,
        targetHasActiveScholarship: false,
      })
    ).toEqual({ ok: false, reason: 'already_paid' });
    expect(
      evaluateScholarshipGrant({
        paidPremiumCount: 8,
        activeScholarshipCount: 0,
        targetHasPaidPremium: false,
        targetHasActiveScholarship: true,
      })
    ).toEqual({ ok: false, reason: 'already_active' });
  });
});

describe('Premium solidario term and access', () => {
  const grant = { starts_at: '2026-01-15T12:00:00.000Z', ends_at: '2027-01-15T12:00:00.000Z' };

  it('lasts 12 calendar months from the grant start', () => {
    const starts = new Date(grant.starts_at);
    const ends = scholarshipEndsAt(starts);
    expect(ends.toISOString()).toBe(grant.ends_at);
    expect(ends.getUTCFullYear() - starts.getUTCFullYear()).toBe(1);
    expect(ends.getUTCMonth()).toBe(starts.getUTCMonth());
    expect(ends.getUTCDate()).toBe(starts.getUTCDate());
  });

  it('gives Premium while the scholarship is in force', () => {
    const state = { ...free, scholarship: grant };
    expect(isScholarshipActive(grant, now)).toBe(true);
    expect(effectivePlan(state, now)).toBe('premium');
    expect(planSource(state, now)).toBe('scholarship');
  });

  it('returns to Free when the 12 months elapse', () => {
    const expiredAt = new Date('2027-01-15T12:00:00.001Z');
    const state = { ...free, scholarship: grant };
    expect(isScholarshipActive(grant, expiredAt)).toBe(false);
    expect(effectivePlan(state, expiredAt)).toBe('free');
    expect(planSource(state, expiredAt)).toBeNull();
  });

  it('returns to Free if the scholarship is revoked', () => {
    const revoked = { ...grant, revoked_at: '2026-03-01T00:00:00Z' };
    const state = { ...free, scholarship: revoked };
    expect(isScholarshipActive(revoked, now)).toBe(false);
    expect(effectivePlan(state, now)).toBe('free');
    expect(planSource(state, now)).toBeNull();
  });

  it('keeps paid Premium ahead of a scholarship on the same account', () => {
    const state = { ...paid, scholarship: grant };
    expect(effectivePlan(state, now)).toBe('premium');
    expect(planSource(state, now)).toBe('paid');
    expect(isPaidSubscription(state)).toBe(true);
  });

  it('formats the end date as dd/mm/aaaa for the settings copy', () => {
    expect(formatScholarshipEndDate('2027-01-15T12:00:00Z')).toBe('15/01/2027');
  });
});

describe('Premium solidario surfaces', () => {
  it('states the solidarity commitment on the landing pricing section', () => {
    const source = readFileSync(join(process.cwd(), 'components/landing/PricingSection.tsx'), 'utf8');
    expect(source).toContain('Por cada 4 Premium, becamos 1 a quien no puede pagarlo.');
    expect(source).toContain('USD 7/mes');
  });

  it('shows the scholarship copy in settings and hides cancellation', () => {
    const source = readFileSync(join(process.cwd(), 'components/settings/SettingsForm.tsx'), 'utf8');
    expect(source).toContain('Beca Premium solidario hasta');
    expect(source).toContain('!isScholarshipPlan');
  });
});

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  quota: vi.fn(),
  grant: vi.fn(),
}));
vi.mock('@/lib/admin-auth', () => ({ verifyAdminBearer: (...args: unknown[]) => mocks.verify(...args) }));
vi.mock('@/lib/services/subscriptions', () => ({
  subscriptionsService: {
    getScholarshipQuota: (...args: unknown[]) => mocks.quota(...args),
    grantScholarship: (...args: unknown[]) => mocks.grant(...args),
  },
}));

import { GET, POST } from '@/app/api/admin/premium-scholarships/route';

describe('admin scholarship assignment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockReturnValue(true);
    mocks.quota.mockResolvedValue({
      paid_premium_count: 8,
      quota: 2,
      active_scholarships: 1,
      remaining: 1,
    });
    mocks.grant.mockResolvedValue({ id: 'grant-1', user_id: 'user-1' });
  });

  it('refuses callers without the admin bearer', async () => {
    mocks.verify.mockReturnValue(false);
    expect((await GET(new Request('http://localhost/api/admin/premium-scholarships'))).status).toBe(401);
    expect(
      (await POST(new Request('http://localhost/api/admin/premium-scholarships', { method: 'POST', body: '{}' }))).status
    ).toBe(401);
    expect(mocks.quota).not.toHaveBeenCalled();
    expect(mocks.grant).not.toHaveBeenCalled();
  });

  it('returns the paid-only quota to an admin', async () => {
    const response = await GET(
      new Request('http://localhost/api/admin/premium-scholarships', { headers: { authorization: 'Bearer secret' } })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      paid_premium_count: 8,
      quota: 2,
      active_scholarships: 1,
      remaining: 1,
    });
  });

  it('grants a scholarship through the service-role RPC', async () => {
    const response = await POST(
      new Request('http://localhost/api/admin/premium-scholarships', {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({ user_id: 'user-1', source: 'organizacion', reason: 'becario' }),
      })
    );
    expect(response.status).toBe(201);
    expect(mocks.grant).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      source: 'organizacion',
      reason: 'becario',
    });
  });

  it('maps a quota SQL rejection to a conflict', async () => {
    mocks.grant.mockRejectedValue({ message: 'premium_scholarship_quota' });
    const response = await POST(
      new Request('http://localhost/api/admin/premium-scholarships', {
        method: 'POST',
        headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
        body: JSON.stringify({ user_id: 'user-1', source: 'postulacion' }),
      })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'No hay cupo de becas. El cupo es 1 cada 4 suscripciones Premium pagas activas.',
    });
  });
});
