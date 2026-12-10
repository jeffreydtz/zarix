import { describe, expect, it } from 'vitest';
import { effectivePlan, PLAN_ERROR_MESSAGES, PLAN_LIMITS, planError } from '@/lib/plans/rules';

describe('plan policy (thesis 6.5.1 3/20 with grandfathering)', () => {
  it('keeps existing ACTIVE and GRACE_PERIOD users on Premium without a paid period', () => {
    expect(effectivePlan({ status: 'ACTIVE', current_period_end: null, grace_period_end: null })).toBe('premium');
    expect(effectivePlan({ status: 'GRACE_PERIOD', current_period_end: null, grace_period_end: null })).toBe('premium');
  });

  it('treats new unsigned accounts as Free', () => {
    expect(effectivePlan({ status: 'CANCELED', current_period_end: null, grace_period_end: null })).toBe('free');
    expect(effectivePlan({ status: 'PAST_DUE', current_period_end: null, grace_period_end: null })).toBe('free');
    expect(effectivePlan(null)).toBe('free');
  });

  it('keeps canceled Premium until the paid period ends', () => {
    expect(effectivePlan({
      status: 'CANCELED',
      current_period_end: '2099-01-01T00:00:00Z',
      grace_period_end: null,
    })).toBe('premium');
    expect(effectivePlan({
      status: 'CANCELED',
      current_period_end: '2000-01-01T00:00:00Z',
      grace_period_end: null,
    })).toBe('free');
  });

  it('declares thesis 3/20 account limits and OCR/IA cupos', () => {
    expect(PLAN_LIMITS.free).toEqual({ accounts: 3, ocr: 0, ai: 0 });
    expect(PLAN_LIMITS.premium).toEqual({ accounts: 20, ocr: 20, ai: 40 });
  });

  it('maps SQL plan errors to Spanish API messages', () => {
    expect(planError({ message: 'plan_account_limit' })).toEqual(PLAN_ERROR_MESSAGES.plan_account_limit);
    expect(planError({ message: 'ERROR: plan_premium_required' })).toEqual(PLAN_ERROR_MESSAGES.plan_premium_required);
    expect(PLAN_ERROR_MESSAGES.plan_account_limit.message).toContain('3 en Free');
    expect(PLAN_ERROR_MESSAGES.plan_account_limit.message).toContain('20 en Premium');
  });

  it('treats an in-force scholarship as Premium with source scholarship', () => {
    const grant = { starts_at: '2026-01-01T00:00:00Z', ends_at: '2027-01-01T00:00:00Z' };
    const state = {
      status: 'CANCELED',
      current_period_end: null,
      grace_period_end: null,
      scholarship: grant,
    };
    expect(effectivePlan(state, new Date('2026-06-01T00:00:00Z'))).toBe('premium');
  });
});
