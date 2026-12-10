import {
  effectivePlan,
  isPaidSubscription,
  isScholarshipActive,
  scholarshipQuota,
  type PlanState,
  type ScholarshipSource,
  type ScholarshipState,
} from '@/lib/plans/rules';
import { createServiceClientSync } from '@/lib/supabase/server';
import type { SubscriptionStatus } from '@/types/database';

export interface PremiumScholarship extends ScholarshipState {
  id: string;
  source: ScholarshipSource;
}

export interface UserSubscriptionState {
  status: SubscriptionStatus;
  mp_preapproval_id: string | null;
  current_period_end: string | null;
  grace_period_end: string | null;
  scholarship?: PremiumScholarship | null;
}

export type SubscriptionSnapshot = Pick<
  UserSubscriptionState,
  'status' | 'mp_preapproval_id' | 'current_period_end' | 'grace_period_end'
>;

export interface UpdateSubscriptionStateInput {
  userId: string;
  status: SubscriptionStatus;
  currentPeriodEnd?: string | null;
  gracePeriodEnd?: string | null;
  mpPreapprovalId?: string | null;
  /** Snapshot read before a provider lookup; stale concurrent writes must retry. */
  expectedState?: SubscriptionSnapshot;
}

export class SubscriptionAccessError extends Error {
  readonly status: SubscriptionStatus | null;

  constructor(message: string, status: SubscriptionStatus | null) {
    super(message);
    this.name = 'SubscriptionAccessError';
    this.status = status;
  }
}

function asScholarship(row: {
  id: string;
  starts_at: string;
  ends_at: string;
  source: string;
  revoked_at?: string | null;
} | null): PremiumScholarship | null {
  if (!row) return null;
  if (row.source !== 'organizacion' && row.source !== 'postulacion') return null;
  const grant: PremiumScholarship = {
    id: row.id,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    source: row.source,
    revoked_at: row.revoked_at ?? null,
  };
  return isScholarshipActive(grant) ? grant : null;
}

class SubscriptionsService {
  async getActiveScholarship(userId: string, now = new Date()): Promise<PremiumScholarship | null> {
    const supabase = createServiceClientSync();
    const nowIso = now.toISOString();
    const { data, error } = await supabase
      .from('premium_grants')
      .select('id, starts_at, ends_at, source, revoked_at')
      .eq('user_id', userId)
      .is('revoked_at', null)
      .lte('starts_at', nowIso)
      .gte('ends_at', nowIso)
      .order('ends_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      if ((error as { code?: string }).code === 'PGRST116') return null;
      throw error;
    }
    return asScholarship(data);
  }

  async getUserState(userId: string): Promise<UserSubscriptionState | null> {
    const supabase = createServiceClientSync();
    const [{ data, error }, scholarship] = await Promise.all([
      supabase
        .from('users')
        .select('status, current_period_end, grace_period_end, mp_preapproval_id')
        .eq('id', userId)
        .single(),
      this.getActiveScholarship(userId),
    ]);

    if (error) {
      if ((error as { code?: string }).code === 'PGRST116') {
        return null;
      }
      throw error;
    }

    return { ...data, scholarship };
  }

  hasOrchestratorAccess(state: PlanState): boolean {
    return effectivePlan(state) === 'premium';
  }

  /** Billing/support metrics: paid Mercado Pago agreements only. */
  isPaidBillingAccount(state: PlanState | null): boolean {
    return isPaidSubscription(state);
  }

  getDeniedMessage(status: SubscriptionStatus | null): string {
    if (status === 'PAST_DUE') {
      return 'Tu suscripción está vencida por falta de pago. Actualizá tu método de pago para volver a usar el orquestador.';
    }
    return 'Esta función es de Premium. Pasate a Premium para usarla.';
  }

  async ensureOrchestratorAccess(userId: string): Promise<SubscriptionStatus> {
    const state = await this.getUserState(userId);
    const status = state?.status ?? null;
    if (!state || !this.hasOrchestratorAccess(state)) {
      throw new SubscriptionAccessError(this.getDeniedMessage(status), status);
    }
    return state.status;
  }

  async updateUserState(input: UpdateSubscriptionStateInput): Promise<UserSubscriptionState> {
    const supabase = createServiceClientSync();
    const payload: {
      status: SubscriptionStatus;
      current_period_end?: string | null;
      grace_period_end?: string | null;
      mp_preapproval_id?: string | null;
    } = {
      status: input.status,
    };

    if (input.currentPeriodEnd !== undefined) {
      payload.current_period_end = input.currentPeriodEnd;
    }
    if (input.gracePeriodEnd !== undefined) {
      payload.grace_period_end = input.gracePeriodEnd;
    }
    if (input.mpPreapprovalId !== undefined) {
      payload.mp_preapproval_id = input.mpPreapprovalId;
    }

    let query = supabase.from('users').update(payload).eq('id', input.userId);
    if (input.expectedState) {
      query = query.eq('status', input.expectedState.status);
      for (const field of ['mp_preapproval_id', 'current_period_end', 'grace_period_end'] as const) {
        const value = input.expectedState[field];
        query = value == null ? query.is(field, null) : query.eq(field, value);
      }
    }
    const { data, error } = await query
      .select('status, current_period_end, grace_period_end, mp_preapproval_id')
      .single();

    if (error) throw error;
    return data;
  }

  async getScholarshipQuota(): Promise<{
    paid_premium_count: number;
    quota: number;
    active_scholarships: number;
    remaining: number;
  }> {
    const supabase = createServiceClientSync();
    const [{ data: paid, error: paidError }, { data: active, error: activeError }] = await Promise.all([
      supabase.rpc('paid_premium_count'),
      supabase.rpc('active_premium_scholarship_count'),
    ]);
    if (paidError) throw paidError;
    if (activeError) throw activeError;
    const paidPremiumCount = Number(paid ?? 0);
    const activeScholarships = Number(active ?? 0);
    const quota = scholarshipQuota(paidPremiumCount);
    return {
      paid_premium_count: paidPremiumCount,
      quota,
      active_scholarships: activeScholarships,
      remaining: Math.max(0, quota - activeScholarships),
    };
  }

  async grantScholarship(input: {
    userId: string;
    source: ScholarshipSource;
    reason?: string;
    grantedBy?: string | null;
  }) {
    const supabase = createServiceClientSync();
    const { data, error } = await supabase.rpc('grant_premium_scholarship', {
      p_user_id: input.userId,
      p_source: input.source,
      p_reason: input.reason ?? '',
      p_granted_by: input.grantedBy ?? null,
    });
    if (error) throw error;
    return data;
  }
}

export const subscriptionsService = new SubscriptionsService();
