import { ApiError } from '@/lib/api-handler';
import {
  effectivePlan,
  PLAN_ERROR_MESSAGES,
  planSource,
  type PlanName,
  type PlanSource,
  type PlanState,
} from '@/lib/plans/rules';
import { subscriptionsService } from '@/lib/services/subscriptions';

export async function getUserPlan(
  userId: string
): Promise<{ plan: PlanName; source: PlanSource | null; state: PlanState | null }> {
  const state = await subscriptionsService.getUserState(userId);
  return { plan: effectivePlan(state), source: planSource(state), state };
}

export async function requirePremium(userId: string): Promise<void> {
  const { plan } = await getUserPlan(userId);
  if (plan !== 'premium') {
    throw new ApiError(
      PLAN_ERROR_MESSAGES.plan_premium_required.message,
      PLAN_ERROR_MESSAGES.plan_premium_required.status
    );
  }
}
