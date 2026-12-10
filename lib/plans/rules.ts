/** Thesis 6.5.1: Free 3 active accounts; Premium 20. OCR/IA cupos apply on Premium. */
export const PLAN_LIMITS = {
  free: { accounts: 3, ocr: 0, ai: 0 },
  premium: { accounts: 20, ocr: 20, ai: 40 },
} as const;
export type PlanName = keyof typeof PLAN_LIMITS;
export type MeteredFeature = 'ocr' | 'ai';
export type PlanSource = 'paid' | 'scholarship';
export type ScholarshipSource = 'organizacion' | 'postulacion';
export type ScholarshipGrantDenial = 'quota' | 'already_paid' | 'already_active';

/** One 12-month scholarship seat per this many active paid Premium subscriptions. */
export const SCHOLARSHIP_PAID_RATIO = 4;
export const SCHOLARSHIP_MONTHS = 12;

export interface ScholarshipState {
  starts_at: string;
  ends_at: string;
  revoked_at?: string | null;
  source?: ScholarshipSource;
}

export interface PlanState {
  status: string;
  current_period_end: string | null;
  grace_period_end: string | null;
  mp_preapproval_id?: string | null;
  scholarship?: ScholarshipState | null;
}

function future(value: string | null | undefined, now: Date): boolean {
  return value != null && Number.isFinite(Date.parse(value)) && Date.parse(value) > now.getTime();
}

function inclusiveRange(start: string, end: string, now: Date): boolean {
  const t = now.getTime();
  const from = Date.parse(start);
  const to = Date.parse(end);
  return Number.isFinite(from) && Number.isFinite(to) && from <= t && t <= to;
}

export function isScholarshipActive(
  grant: ScholarshipState | null | undefined,
  now = new Date()
): boolean {
  if (!grant || grant.revoked_at) return false;
  return inclusiveRange(grant.starts_at, grant.ends_at, now);
}

/**
 * Paid Premium for quotas and billing metrics: ACTIVE + Mercado Pago preapproval.
 * Scholarships and grandfathered ACTIVE rows without a preapproval do not count.
 */
export function isPaidSubscription(state: PlanState | null | undefined): boolean {
  if (!state) return false;
  return state.status === 'ACTIVE' && Boolean(state.mp_preapproval_id);
}

/**
 * Subscription-side Premium (paid, grace, or grandfathered). Ignores scholarships
 * so billing/support doors stay on real payments.
 */
export function hasPaidPlanAccess(state: PlanState | null, now = new Date()): boolean {
  if (!state) return false;
  if (state.status === 'ACTIVE' || state.status === 'GRACE_PERIOD') return true;
  return state.status === 'CANCELED' && future(state.current_period_end, now);
}

export function scholarshipQuota(paidPremiumCount: number): number {
  if (!Number.isFinite(paidPremiumCount) || paidPremiumCount <= 0) return 0;
  return Math.floor(paidPremiumCount / SCHOLARSHIP_PAID_RATIO);
}

export function evaluateScholarshipGrant(input: {
  paidPremiumCount: number;
  activeScholarshipCount: number;
  targetHasPaidPremium: boolean;
  targetHasActiveScholarship: boolean;
}): { ok: true } | { ok: false; reason: ScholarshipGrantDenial } {
  if (input.targetHasPaidPremium) return { ok: false, reason: 'already_paid' };
  if (input.targetHasActiveScholarship) return { ok: false, reason: 'already_active' };
  if (input.activeScholarshipCount >= scholarshipQuota(input.paidPremiumCount)) {
    return { ok: false, reason: 'quota' };
  }
  return { ok: true };
}

/** Calendar term used by the grant RPC (`starts_at + interval '12 months'`). */
export function scholarshipEndsAt(startsAt: Date, months = SCHOLARSHIP_MONTHS): Date {
  return new Date(
    Date.UTC(
      startsAt.getUTCFullYear(),
      startsAt.getUTCMonth() + months,
      startsAt.getUTCDate(),
      startsAt.getUTCHours(),
      startsAt.getUTCMinutes(),
      startsAt.getUTCSeconds(),
      startsAt.getUTCMilliseconds()
    )
  );
}

export function formatScholarshipEndDate(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Intl.DateTimeFormat('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'America/Argentina/Buenos_Aires',
  }).format(new Date(parsed));
}

/**
 * Grandfathering: ACTIVE / GRACE_PERIOD keep Premium even without a paid period.
 * New signups are CANCELED with no period, so they resolve as Free.
 * A canceled renewal keeps already-paid Premium until current_period_end.
 * An unrevoked scholarship in [starts_at, ends_at] is also Premium.
 */
export function effectivePlan(state: PlanState | null, now = new Date()): PlanName {
  if (hasPaidPlanAccess(state, now)) return 'premium';
  if (isScholarshipActive(state?.scholarship, now)) return 'premium';
  return 'free';
}

export function planSource(state: PlanState | null, now = new Date()): PlanSource | null {
  if (hasPaidPlanAccess(state, now)) return 'paid';
  if (isScholarshipActive(state?.scholarship, now)) return 'scholarship';
  return null;
}

export const PLAN_ERROR_MESSAGES: Readonly<Record<string, { status: number; message: string }>> = {
  plan_account_limit: {
    status: 403,
    message:
      'Alcanzaste el límite de cuentas activas de tu plan (3 en Free, 20 en Premium). Archivá una cuenta o pasate a Premium.',
  },
  plan_premium_required: {
    status: 403,
    message: 'Esta función es de Premium. Pasate a Premium para usarla.',
  },
  plan_quota_exhausted: {
    status: 429,
    message: 'Alcanzaste el cupo de esta función para tu ciclo. Se renueva con el próximo período abonado.',
  },
  plan_request_in_progress: { status: 409, message: 'Esta solicitud ya está en proceso. Esperá antes de reintentar.' },
  plan_invalid_selection: { status: 400, message: 'La solicitud no corresponde a tu usuario.' },
  plan_request_conflict: { status: 409, message: 'La clave de esta solicitud ya se usó con otro contenido.' },
  premium_scholarship_quota: {
    status: 409,
    message: 'No hay cupo de becas. El cupo es 1 cada 4 suscripciones Premium pagas activas.',
  },
  premium_scholarship_already_paid: {
    status: 409,
    message: 'Esa cuenta ya tiene Premium pago.',
  },
  premium_scholarship_already_active: {
    status: 409,
    message: 'Esa cuenta ya tiene una beca vigente.',
  },
  premium_scholarship_forbidden: { status: 403, message: 'No autorizado.' },
  premium_scholarship_user_missing: { status: 404, message: 'No encontramos esa cuenta.' },
  premium_scholarship_invalid_source: { status: 400, message: 'La fuente de la beca no es válida.' },
};

export function planError(error: unknown) {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (PLAN_ERROR_MESSAGES[message]) return PLAN_ERROR_MESSAGES[message];
  for (const [key, value] of Object.entries(PLAN_ERROR_MESSAGES)) {
    if (message.includes(key)) return value;
  }
  return undefined;
}
