import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api-handler';
import { PLAN_ERROR_MESSAGES } from '@/lib/plans/rules';

const mocks = vi.hoisted(() => ({ getUserState: vi.fn() }));
vi.mock('@/lib/services/subscriptions', () => ({
  subscriptionsService: { getUserState: (...args: unknown[]) => mocks.getUserState(...args) },
}));

import { getUserPlan, requirePremium } from '@/lib/plans/access';

describe('plan access', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads an existing ACTIVE account as grandfathered Premium', async () => {
    mocks.getUserState.mockResolvedValue({
      status: 'ACTIVE',
      current_period_end: null,
      grace_period_end: null,
      mp_preapproval_id: null,
    });
    await expect(getUserPlan('existing')).resolves.toMatchObject({ plan: 'premium' });
    await expect(requirePremium('existing')).resolves.toBeUndefined();
  });

  it('reads a new CANCELED account as Free and rejects Premium-only work', async () => {
    mocks.getUserState.mockResolvedValue({
      status: 'CANCELED',
      current_period_end: null,
      grace_period_end: null,
      mp_preapproval_id: null,
    });
    await expect(getUserPlan('new-user')).resolves.toMatchObject({ plan: 'free' });
    await expect(requirePremium('new-user')).rejects.toBeInstanceOf(ApiError);
    await expect(requirePremium('new-user')).rejects.toMatchObject({
      status: 403,
      message: PLAN_ERROR_MESSAGES.plan_premium_required.message,
    });
  });

  it('reads an in-force scholarship as Premium without a paid subscription', async () => {
    mocks.getUserState.mockResolvedValue({
      status: 'CANCELED',
      current_period_end: null,
      grace_period_end: null,
      mp_preapproval_id: null,
      scholarship: { starts_at: '2026-01-01T00:00:00Z', ends_at: '2027-01-01T00:00:00Z' },
    });
    await expect(getUserPlan('scholar')).resolves.toMatchObject({
      plan: 'premium',
      source: 'scholarship',
    });
    await expect(requirePremium('scholar')).resolves.toBeUndefined();
  });
});
